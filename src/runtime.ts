import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { resolve } from "node:path";
import { parseCreateArgs } from "./commands";
import { catalogPath, createProfileSpace, createSpace, discoverSkillSources, loadSnapshot, readAgentsSource, readDefault, scanCatalog, writeDefault } from "./catalog";
import type { SpacesHost } from "./host";
import { decodeSessionEntry, effectiveRef, filterCompletions, parseSpaceId, recoverPrevious, requestActivation, retryActivation, selectNewestSpaceEntry, statesEquivalent } from "./state";
import { collectResidualSkills, compareLoadedSkills, verifyBase } from "./verify";
import {
  SpaceError, asOperationId, asSpaceId, asWorkspaceRoot, type ActiveSpaceState, type ActivateSpaceInput,
  type CompletionEntry, type CreateProfileInput, type CreateSpaceInput, type PromptOptionsView,
  type SessionStartEvent, type ResourcesDiscoverEvent, type BeforeAgentStartEvent, type SpaceRef,
  type SpaceId, type SpaceSessionEntry, type Snapshot, type ToolResult, type TurnVerificationCache, type VerificationResult,
  type WorkspaceRoot,
} from "./types";

const INACTIVE: ActiveSpaceState = { status: "inactive", previous: null };
const newOperation = () => asOperationId(randomUUID());
const refId = (state: ActiveSpaceState) => state.status === "active" ? state.current.id : state.status === "activating" || state.status === "failed" ? state.target?.id ?? null : null;

export class SpaceRuntime {
  private host!: SpacesHost;
  private root: WorkspaceRoot | null = null;
  private state: ActiveSpaceState = INACTIVE;
  private entries: CompletionEntry[] = [];
  private completionDiagnostic: "completion_catalog_unavailable" | null = null;
  private reloadRequired = false;
  private turnCache: TurnVerificationCache | null = null;
  private residual: string[] = [];
  private lastSnapshot: Snapshot | null = null;

  constructor(private readonly configDirName: string) {}

  private requireRoot(): WorkspaceRoot {
    if (!this.root) throw new SpaceError("workspace_unresolved", "Workspace root is unresolved.");
    return this.root;
  }
  private trust(): void {
    if (!this.host.isProjectTrusted()) throw new SpaceError("project_untrusted", "Run /trust and restart Step Code, or start an approved session with --approve. /reload alone does not grant trust.");
  }
  private commit(state: ActiveSpaceState): void {
    this.host.appendSpaceEntry({ schemaVersion: 2, workspaceRoot: this.requireRoot(), state });
    this.state = state;
    this.turnCache = null;
    this.reloadRequired = false;
  }
  private async refreshCompletions(root = this.root): Promise<void> {
    if (!root || !this.host.isProjectTrusted()) { this.entries = []; return; }
    const scan = await scanCatalog(root, this.configDirName);
    this.entries = [...scan.entries];
    this.completionDiagnostic = scan.diagnostic;
  }
  private async revalidateRoot(): Promise<WorkspaceRoot> {
    const resolved = asWorkspaceRoot(await realpath(this.host.cwd));
    if (this.root && resolved !== this.root) throw new SpaceError("workspace_unresolved", "Workspace root changed; start a new session.");
    if (!this.root) this.root = resolved;
    return resolved;
  }
  completions(prefix: string): CompletionEntry[] | null {
    if (!this.host?.isProjectTrusted()) {
      this.entries = [];
      this.completionDiagnostic = null;
      return filterCompletions([], prefix, null);
    }
    const active = this.state.status === "activating" && this.state.apply === "queued" ? this.state.recovery : effectiveRef(this.state);
    return filterCompletions(this.entries, prefix, active);
  }
  isActive(id: string): boolean { return effectiveRef(this.state)?.id === id; }

  async startSession(event: SessionStartEvent, host: SpacesHost): Promise<void> {
    this.host = host;
    this.root = null; this.state = INACTIVE; this.entries = []; this.turnCache = null; this.residual = [];
    this.lastSnapshot = null;
    this.completionDiagnostic = null; this.reloadRequired = false;
    let root: WorkspaceRoot;
    try { root = await this.revalidateRoot(); } catch {
      host.notify("workspace_unresolved", "error"); return;
    }
    const selected = selectNewestSpaceEntry(host.getBranch());
    const decoded = selected.found ? decodeSessionEntry(selected.value, root) : { kind: "none" as const };
    if (decoded.kind === "legacy") host.notify("legacy_space_state_ignored", "warning");
    if (decoded.kind === "fail_closed") {
      this.state = { status: "failed", operationId: newOperation(), target: null, recovery: null, error: { code: "invalid_space_state", message: "Newest SPACE session state is malformed or from a future schema." } };
      host.notify("invalid_space_state", "error");
      return;
    }
    const restored = decoded.kind === "restored" ? decoded.state : null;
    if (!host.isProjectTrusted()) {
      this.entries = [];
      if (restored?.status === "activating" && restored.target === null) {
        if (restored.apply === "queued") {
          this.commit({ status: "inactive", previous: restored.recovery });
          host.notify("activation_interrupted", "warning");
        } else this.state = restored;
        return;
      }
      if (restored?.status === "active") {
        this.state = { status: "failed", operationId: newOperation(), target: restored.current, recovery: restored.previous, error: { code: "project_untrusted", message: "Project trust is inactive." } };
        try { host.appendSpaceEntry({ schemaVersion: 2, workspaceRoot: root, state: this.state }); } catch { /* Memory remains fail-closed. */ }
      } else if (restored?.status === "activating" && restored.target) {
        this.state = { ...restored, status: "failed", error: { code: "project_untrusted", message: "Project trust is inactive." } };
        try { host.appendSpaceEntry({ schemaVersion: 2, workspaceRoot: root, state: this.state }); } catch { /* Memory remains fail-closed. */ }
      } else if (restored?.status === "failed" && restored.target) {
        this.state = { ...restored, error: { code: "project_untrusted", message: "Project trust is inactive." } };
        try { host.appendSpaceEntry({ schemaVersion: 2, workspaceRoot: root, state: this.state }); } catch { /* Memory remains fail-closed. */ }
      } else this.state = restored ?? INACTIVE;
      host.notify("project_untrusted: Run /trust and restart Step Code, or use --approve. /reload alone does not grant trust.", "warning");
      return;
    }
    await this.refreshCompletions();
    if (restored) {
      if (restored.status === "activating" && restored.apply === "queued") {
        if (restored.recovery) {
          try { await loadSnapshot(root, restored.recovery.id, this.configDirName, restored.recovery.digest); } catch { /* Verification will report the recovery failure. */ }
          this.commit({ status: "active", current: restored.recovery, previous: null });
        } else this.commit({ status: "inactive", previous: null });
        host.notify("activation_interrupted", "warning"); return;
      }
      if (restored.status === "active") {
        try {
          const current = await loadSnapshot(root, restored.current.id, this.configDirName);
          if (current.digest !== restored.current.digest) {
            const pinned = await loadSnapshot(root, restored.current.id, this.configDirName, restored.current.digest).catch(() => null);
            if (pinned && this.onlyAgentsChanged(pinned, current)) { this.lastSnapshot = current; this.commit({ status: "active", current: current.ref, previous: restored.previous }); }
            else { this.lastSnapshot = null; this.state = restored; }
          } else { this.lastSnapshot = current; this.state = restored; }
        } catch (error) {
          this.state = restored;
        }
      } else this.state = restored;
      return;
    }
    let pointer;
    try { pointer = await readDefault(root, this.configDirName); }
    catch (error) {
      this.commit(INACTIVE);
      host.notify(error instanceof SpaceError ? error.code : "invalid_default", "warning");
      return;
    }
    if (pointer.kind === "absent") { this.commit(INACTIVE); return; }
    if (pointer.kind === "invalid") { this.commit(INACTIVE); host.notify("invalid_default", "warning"); return; }
    if (pointer.kind === "unavailable") { this.commit(INACTIVE); host.notify("default_unavailable", "warning"); return; }
    this.commit({ status: "activating", operationId: newOperation(), target: pointer.target.ref, recovery: null, apply: "applying" });
  }

  async prepareShutdown(event: { reason: string }, host: SpacesHost): Promise<void> {
    if (event.reason !== "reload" || this.state.status !== "active") return;
    this.host = host;
    try {
      await this.revalidateRoot();
      if (!host.isProjectTrusted()) return;
      const current = await loadSnapshot(this.requireRoot(), this.state.current.id, this.configDirName);
      if (current.digest === this.state.current.digest) { this.lastSnapshot = current; return; }
      const previous = this.lastSnapshot;
      if (!previous) return;
      if (this.onlyAgentsChanged(previous, current)) {
        this.commit({ status: "active", current: current.ref, previous: this.state.previous });
      } else if (!previous.manifestBytes.equals(current.manifestBytes) || JSON.stringify(previous.manifest.skills) !== JSON.stringify(current.manifest.skills)) {
        this.fail(new SpaceError("snapshot_mismatch", "Manifest changes require /space retry."));
      } else {
        this.commit({ status: "activating", operationId: newOperation(), target: current.ref, recovery: this.state.previous, apply: "applying" });
      }
    } catch (error) { this.fail(error); }
  }

  private async snapshotForRef(ref: SpaceRef): Promise<Snapshot | null> {
    try { return await loadSnapshot(ref.workspaceRoot, ref.id, this.configDirName, ref.digest); } catch { return null; }
  }
  private onlyAgentsChanged(before: Snapshot, after: Snapshot): boolean {
    return before.manifestBytes.equals(after.manifestBytes) &&
      JSON.stringify(before.manifest.skills) === JSON.stringify(after.manifest.skills) && before.skillFiles.length === after.skillFiles.length &&
      before.skillFiles.every((file, i) => file.relativePath === after.skillFiles[i]?.relativePath && file.bytes.equals(after.skillFiles[i]?.bytes ?? Buffer.alloc(0)));
  }

  async discoverResources(_event: ResourcesDiscoverEvent, host: SpacesHost): Promise<{ skillPaths: string[] }> {
    this.host = host;
    try { await this.revalidateRoot(); } catch { return { skillPaths: [] }; }
    if (!host.isProjectTrusted()) {
      if (this.state.status === "active" || (this.state.status === "activating" && this.state.target)) this.failTrust(true);
      return { skillPaths: [] };
    }
    const ref = effectiveRef(this.state);
    if (!ref) return { skillPaths: [] };
    try {
      const snapshot = await loadSnapshot(this.root!, ref.id, this.configDirName, ref.digest);
      return { skillPaths: [...snapshot.skillPaths] };
    } catch (error) {
      if (error instanceof SpaceError && error.code === "snapshot_mismatch" && this.state.status === "active" && this.lastSnapshot) {
        const current = await loadSnapshot(this.root!, ref.id, this.configDirName);
        if (this.onlyAgentsChanged(this.lastSnapshot, current)) return { skillPaths: [...current.skillPaths] };
      }
      if (error instanceof SpaceError) host.notify(error.code, "error");
      this.reloadRequired = true;
      if (this.state.status === "activating") {
        try { this.commit({ ...this.state, status: "failed", error: { code: "discovery_failed", message: "SPACE resource discovery failed." } }); } catch { /* The next verification fails closed. */ }
      }
      return { skillPaths: [] };
    }
  }

  private async verify(ref: SpaceRef | null, options: PromptOptionsView | undefined, systemPrompt?: string, promptHasSpaceBlock?: boolean): Promise<VerificationResult> {
    const trusted = this.host.isProjectTrusted();
    if (ref) {
      let snapshot: Snapshot;
      try { snapshot = await loadSnapshot(this.requireRoot(), ref.id, this.configDirName, ref.digest); }
      catch (error) {
        const residualSpaceSkills = await collectResidualSkills(options, catalogPath(this.requireRoot(), this.configDirName), trusted);
        return { verified: false, code: error instanceof SpaceError ? error.code : "snapshot_mismatch", message: "SPACE snapshot validation failed.", residualSpaceSkills };
      }
      return compareLoadedSkills(snapshot, options, catalogPath(this.requireRoot(), this.configDirName));
    }
    return verifyBase(options, systemPrompt, catalogPath(this.requireRoot(), this.configDirName), promptHasSpaceBlock, trusted);
  }

  private cacheKey(ref: SpaceRef | null): string { return ref ? `${ref.workspaceRoot}\0${ref.id}\0${ref.digest}` : "base"; }
  private remember(options: PromptOptionsView | undefined, ref: SpaceRef | null, promptHasSpaceBlock = false): void {
    this.turnCache = { stateKey: this.cacheKey(ref), digest: ref?.digest ?? null, promptOptions: clonePromptOptions(options), promptHasSpaceBlock, verification: "observed" };
  }
  private setResidual(skills: readonly { name: string }[]): void { this.residual = skills.map(s => s.name); }

  async beforeAgentStart(event: BeforeAgentStartEvent, host: SpacesHost): Promise<{ systemPrompt: string }> {
    this.host = host;
    const unchanged = event.systemPrompt;
    try {
      await this.revalidateRoot();
      const effective = effectiveRef(this.state);
      this.remember(event.systemPromptOptions, effective, event.systemPrompt.includes("<!-- stepcode-spaces:"));
      if (!host.isProjectTrusted() && effective) {
        if (this.state.status === "activating" && this.state.target === null) {
          this.turnCache = null;
          return { systemPrompt: unchanged };
        }
        this.failTrust(true); this.setResidual([]); this.turnCache = null; host.notify("project_untrusted", "error"); return { systemPrompt: unchanged };
      }
      if (this.state.status === "active" && effective) {
        try {
          const current = await loadSnapshot(this.root!, effective.id, this.configDirName);
          if (current.digest !== effective.digest && this.lastSnapshot && this.onlyAgentsChanged(this.lastSnapshot, current)) {
            this.commit({ status: "active", current: current.ref, previous: this.state.previous });
            return this.verifyAndInject(current.ref, event.systemPromptOptions, unchanged);
          }
          if (current.digest !== effective.digest) this.reloadRequired = true;
        } catch (error) { if (!(error instanceof SpaceError)) throw error; }
      }
      return this.verifyAndInject(effective, event.systemPromptOptions, unchanged);
    } catch (error) {
      this.fail(error); host.notify(error instanceof SpaceError ? error.code : "snapshot_mismatch", "error");
      return { systemPrompt: unchanged };
    }
  }

  private async verifyAndInject(ref: SpaceRef | null, options: PromptOptionsView | undefined, prompt: string): Promise<{ systemPrompt: string }> {
    const result = await this.verify(ref, options, prompt, prompt.includes("<!-- stepcode-spaces:"));
    this.setResidual(result.residualSpaceSkills);
    if (!result.verified) {
      this.fail(new SpaceError(result.code, result.message));
      this.turnCache = null;
      this.host.notify(result.code, "error");
      return { systemPrompt: prompt };
    }
    if (this.state.status === "activating") {
      if (this.state.apply === "applying") this.commit(ref ? { status: "active", current: ref, previous: this.state.recovery } : { status: "inactive", previous: this.state.recovery });
    } else if (this.state.status === "failed") {
      return { systemPrompt: prompt };
    }
    this.turnCache = { stateKey: this.cacheKey(ref), digest: ref?.digest ?? null, promptOptions: clonePromptOptions(options), promptHasSpaceBlock: prompt.includes("<!-- stepcode-spaces:"), verification: "verified" };
    const snapshot = ref ? result.snapshot : null;
    this.lastSnapshot = snapshot;
    if (!snapshot) return { systemPrompt: prompt };
    let nonce = randomUUID();
    while (snapshot.agentsMdText.includes(nonce)) nonce = randomUUID();
    return { systemPrompt: `${prompt}\n\n<!-- stepcode-spaces:${nonce}:begin id=${snapshot.ref.id} digest=${snapshot.ref.digest} -->\n${snapshot.agentsMdText}\n<!-- stepcode-spaces:${nonce}:end -->` };
  }

  private failTrust(persist = true): ActiveSpaceState {
    let next = this.state;
    if (this.state.status === "active") {
      next = { status: "failed", operationId: newOperation(), target: this.state.current, recovery: this.state.previous, error: { code: "project_untrusted", message: "Project trust is inactive." } };
    } else if (this.state.status === "activating") {
      next = { ...this.state, status: "failed", error: { code: "project_untrusted", message: "Project trust is inactive." } };
    }
    if (persist && next !== this.state) {
      try { this.host.appendSpaceEntry({ schemaVersion: 2, workspaceRoot: this.requireRoot(), state: next }); } catch { /* Memory still fails closed. */ }
    }
    this.state = next; this.turnCache = null;
    return this.state;
  }
  private fail(error: unknown): void {
    const code = error instanceof SpaceError ? error.code : "snapshot_mismatch";
    const message = error instanceof SpaceError ? error.message : "SPACE verification failed.";
    const ref = effectiveRef(this.state);
    let next: ActiveSpaceState;
    if (this.state.status === "active") next = { status: "failed", operationId: newOperation(), target: this.state.current, recovery: this.state.previous, error: { code, message } };
    else if (this.state.status === "activating") next = { ...this.state, status: "failed", error: { code, message } };
    else if (ref) next = { status: "failed", operationId: newOperation(), target: ref, recovery: null, error: { code, message } };
    else return;
    try { this.host.appendSpaceEntry({ schemaVersion: 2, workspaceRoot: this.requireRoot(), state: next }); }
    catch { return; }
    this.state = next; this.turnCache = null; this.reloadRequired = true;
  }

  private async persistVerification(ref: SpaceRef | null, result: VerificationResult): Promise<void> {
    this.setResidual(result.residualSpaceSkills);
    if (result.verified) {
      if (this.state.status === "activating") this.commit(ref ? { status: "active", current: ref, previous: this.state.recovery } : { status: "inactive", previous: this.state.recovery });
      this.lastSnapshot = result.snapshot;
      return;
    }
    this.fail(new SpaceError(result.code, result.message));
  }

  private async queueCurrent(): Promise<void> {
    if (this.state.status !== "activating") return;
    try { this.host.queueApply(this.state.operationId); }
    catch {
      const recovery = this.state.recovery;
      this.commit(recovery ? { status: "active", current: recovery, previous: null } : { status: "inactive", previous: null });
      throw new SpaceError("queue_failed", "Could not queue activation. The recovery setup was restored.");
    }
  }

  private async activate(target: SpaceRef | null, explicit: boolean): Promise<ActiveSpaceState["status"]> {
    const transition = requestActivation(this.state, { target, operationId: newOperation(), explicit });
    if (transition.kind === "rejected") throw new SpaceError(transition.code, transition.message);
    if (transition.kind === "unchanged") { this.host.notify(transition.code, "info"); return this.state.status; }
    this.commit(transition.state); await this.queueCurrent();
    this.host.notify(`queued ${target?.id ?? "base setup"}`, "info");
    return this.state.status;
  }

  private async loadId(id: SpaceId): Promise<SpaceRef> { return (await loadSnapshot(this.requireRoot(), id, this.configDirName)).ref; }

  async handleSpaceCommand(raw: string, host: SpacesHost): Promise<void> {
    this.host = host;
    const args = raw.trim();
    if (args === "status") return this.status(host);
    await this.revalidateRoot();
    if (args === "deactivate") {
      const transition = requestActivation(this.state, { target: null, operationId: newOperation(), explicit: false });
      if (transition.kind === "rejected") throw new SpaceError(transition.code, transition.message);
      if (transition.kind === "unchanged") { host.notify("Already on the base setup.", "info"); return; }
      this.commit(transition.state); await this.queueCurrent(); return;
    }
    if (args === "retry") {
      if (this.state.status !== "activating" && this.state.status !== "failed") throw new SpaceError("invalid_arguments", "No activation to retry.");
      let target = this.state.target;
      if (target) { this.trust(); target = await this.loadId(target.id); }
      const next = retryActivation(this.state, { target, operationId: this.state.operationId });
      if (next.kind === "rejected") throw new SpaceError(next.code, next.message);
      if (next.kind !== "changed") return;
      this.commit(next.state); await this.queueCurrent(); return;
    }
    if (args === "previous") {
      const target = recoverPrevious(this.state);
      if (target === "no_recovery_target" || !target || target.workspaceRoot !== this.requireRoot()) throw new SpaceError("no_recovery_target", "There is no previous SPACE to restore.");
      this.trust();
      const snapshot = await loadSnapshot(this.root!, target.id, this.configDirName, target.digest);
      if (this.state.status === "failed") {
        this.commit({ status: "activating", operationId: newOperation(), target: snapshot.ref, recovery: null, apply: "queued" });
      } else { await this.activate(snapshot.ref, true); return; }
      await this.queueCurrent(); return;
    }
    if (args === "create" || args.startsWith("create ")) return this.createCommand(args.slice(6).trim(), host);
    if (args === "default" || args.startsWith("default ")) return this.defaultCommand(args.slice(7).trim(), host);
    if (args === "") {
      this.trust();
      await this.refreshCompletions();
      if (!this.entries.length) { host.notify("space_unavailable", "info"); return; }
      const choice = await host.select("Select a SPACE", this.entries.map(e => `${e.label} [${e.value}]${this.isActive(e.value) ? " (active)" : ""}`));
      const entry = this.entries.find(e => `${e.label} [${e.value}]${this.isActive(e.value) ? " (active)" : ""}` === choice);
      if (!entry) return;
      await this.activate(await this.loadId(asSpaceId(entry.value)), true); return;
    }
    this.trust();
    if (/\s/.test(args)) throw new SpaceError("invalid_arguments", "Expected one SPACE id.");
    const id = parseSpaceId(args);
    await this.activate(await this.loadId(id), true);
  }

  private async status(host: SpacesHost): Promise<void> {
    this.host = host;
    try { await this.revalidateRoot(); }
    catch { host.notify("workspace_unresolved", "error"); return; }
    const trusted = host.isProjectTrusted();
    const options = host.getPromptOptions();
    const ref = effectiveRef(this.state);
    const queued = this.state.status === "activating" && this.state.apply === "queued";
    if (!trusted && (this.state.status === "active" || (this.state.status === "activating" && this.state.target) || (this.state.status === "failed" && this.state.target))) this.failTrust(true);
    let defaultId = "unavailable";
    if (trusted && this.root) {
      try {
        const pointer = await readDefault(this.root, this.configDirName);
        defaultId = pointer.kind === "valid" || pointer.kind === "unavailable" ? pointer.pointer.defaultSpaceId : pointer.kind === "absent" ? "none" : "invalid_default";
      } catch { defaultId = "invalid_default"; }
    }
    if (trusted && ref) {
      const result = await this.verify(ref, options, host.getSystemPrompt());
      if (!queued) await this.persistVerification(ref, result);
      else this.setResidual(result.residualSpaceSkills);
      if (!result.verified) host.notify(result.code, "error");
    } else if (!queued && !ref && (this.state.status === "inactive" || this.state.status === "activating")) {
      const result = await verifyBase(options, host.getSystemPrompt(), catalogPath(this.requireRoot(), this.configDirName), undefined, trusted);
      await this.persistVerification(null, result);
    }
    const current = this.state.status === "active" ? this.state.current : null;
    const target = this.state.status === "activating" || this.state.status === "failed" ? this.state.target : null;
    const catalog = this.root ? catalogPath(this.root, this.configDirName) : "";
    const loaded = options?.skills?.filter(skill => skill.filePath && catalog && (skill.filePath === catalog || skill.filePath.startsWith(`${catalog}/`))).map(skill => skill.name) ?? [];
    const lines = [
      `workspace: ${this.root ?? "unresolved"}`, `trust: ${trusted ? "trusted" : "untrusted"}`, `state: ${this.state.status}`,
      `current: ${current?.id ?? "none"}`, `target: ${refId(this.state) ?? "none"}`, `digest: ${(current ?? target ?? ref)?.digest ?? "none"}`,
      `operation: ${this.state.status === "activating" || this.state.status === "failed" ? this.state.operationId : "none"}`,
      `recovery: ${this.state.status === "activating" || this.state.status === "failed" ? this.state.recovery?.id ?? "none" : this.state.status === "active" || this.state.status === "inactive" ? this.state.previous?.id ?? "none" : "none"}`,
      `default: ${defaultId}`, `diagnostic: ${this.completionDiagnostic ?? "none"}`,
      `reload required: ${this.reloadRequired ? "yes" : "no"}`,
      `loaded skills: ${queued ? "unverified" : loaded.join(", ") || "none"}`,
      `residual skills: ${this.residual.join(", ") || "none"}`,
    ];
    if (this.state.status === "failed") lines.push(`error: ${this.state.error.code}`);
    host.notify(lines.join("\n"), "info");
  }

  async handleApplyCommand(operationId: string, host: SpacesHost): Promise<void> {
    this.host = host;
    await this.revalidateRoot();
    if (this.state.status !== "activating" || this.state.operationId !== operationId) throw new SpaceError("invalid_arguments", "SPACE apply operation does not match current state.");
    if (this.state.apply === "applying") return;
    if (this.state.target) {
      if (!host.isProjectTrusted()) {
        this.failTrust(true);
        throw new SpaceError("project_untrusted", "Project trust is inactive.");
      }
      try { await loadSnapshot(this.requireRoot(), this.state.target.id, this.configDirName, this.state.target.digest); }
      catch (error) {
        this.fail(error);
        throw error instanceof SpaceError ? error : new SpaceError("snapshot_mismatch", "SPACE snapshot changed before apply.");
      }
    }
    this.commit({ ...this.state, apply: "applying" });
    try { await host.reload(); } catch {
      const failed = { ...this.state, status: "failed" as const, error: { code: "reload_failed" as const, message: "Step Code resource reload failed." } };
      try { host.appendSpaceEntry({ schemaVersion: 2, workspaceRoot: this.requireRoot(), state: failed }); this.state = failed; }
      catch { this.state = failed; this.turnCache = null; }
      throw new SpaceError("reload_failed", "Reload failed. Run /space retry.");
    }
  }

  private async createCommand(text: string, host: SpacesHost): Promise<void> {
    this.trust(); await this.revalidateRoot();
    const parsed = parseCreateArgs(text);
    let input: CreateSpaceInput;
    if (parsed.interactive) {
      const name = await host.input("SPACE display name", parsed.id);
      if (name === undefined) throw new SpaceError("confirmation_declined", "Creation cancelled.");
      const description = await host.input("SPACE description", "") ?? "";
      const agentsMd = await host.editor("Edit AGENTS.md", "# SPACE instructions\n");
      if (agentsMd === undefined) throw new SpaceError("confirmation_declined", "Creation cancelled.");
      const sources: string[] = [];
      for (;;) {
        const path = await host.input("Skill source directory");
        if (path === undefined) break;
        if (path.trim()) sources.push(path.trim());
        if (await host.select("Add another skill source?", ["Finish", "Add another"]) !== "Add another") break;
      }
      if (!sources.length) throw new SpaceError("invalid_arguments", "At least one skill source is required.");
      const discovered = await discoverSkillSources(sources.map(path => resolve(host.cwd, path)));
      const selected: string[] = [];
      for (;;) {
        const remaining = discovered.filter(skill => !selected.includes(skill.sourcePath));
        if (!remaining.length) break;
        const choice = await host.select("Select skills to copy", ["Finish", ...remaining.map(skill => `${skill.name}: ${skill.description}`)]);
        if (choice === undefined || choice === "Finish") break;
        const skill = remaining.find(item => `${item.name}: ${item.description}` === choice);
        if (!skill) throw new SpaceError("invalid_arguments", "Invalid skill selection.");
        selected.push(skill.sourcePath);
      }
      if (!selected.length) throw new SpaceError("invalid_arguments", "Select at least one skill.");
      const summary = discovered.filter(skill => selected.includes(skill.sourcePath)).map(skill => `${skill.name} (${skill.sourcePath})`).join("\n");
      if (await host.select(`Selected skills:\n${summary}`, ["Create", "Cancel"]) !== "Create") throw new SpaceError("confirmation_declined", "Creation cancelled.");
      input = { id: parseSpaceId(parsed.id), name, description, agentsMd: Buffer.from(agentsMd), skillSources: selected };
    } else {
      const raw = parsed.input!;
      const { agentsPath, ...rest } = raw;
      input = { ...rest, id: parseSpaceId(raw.id), agentsMd: await readAgentsSource(resolve(host.cwd, agentsPath)), skillSources: raw.skillSources.map(path => resolve(host.cwd, path)) };
    }
    await this.create(input, host);
  }

  private async create(input: CreateSpaceInput, host: SpacesHost): Promise<Snapshot> {
    const targetPath = join(catalogPath(this.requireRoot(), this.configDirName), input.id);
    const result = await host.withFileMutationQueue(targetPath, () => createSpace(this.requireRoot(), this.configDirName, input));
    await this.refreshCompletions();
    host.notify(`created ${input.id}${result.defaultInstalled ? "; default set" : ""}`, "info");
    if (result.defaultError) host.notify(result.defaultError, "warning");
    return result.snapshot;
  }

  private async defaultCommand(text: string, host: SpacesHost): Promise<void> {
    this.trust();
    await this.revalidateRoot();
    if (!text) {
      const pointer = await readDefault(this.requireRoot(), this.configDirName);
      host.notify(pointer.kind === "valid" || pointer.kind === "unavailable" ? `default: ${pointer.pointer.defaultSpaceId}` : pointer.kind === "absent" ? "default: none" : "invalid_default", "info"); return;
    }
    if (text === "--clear") {
      await host.withFileMutationQueue(join(catalogPath(this.requireRoot(), this.configDirName), "default.json"), () => writeDefault(this.requireRoot(), this.configDirName, null));
      await this.refreshCompletions(); host.notify("default cleared", "info"); return;
    }
    if (/\s/.test(text)) throw new SpaceError("invalid_arguments", "Expected one default SPACE id.");
    const id = parseSpaceId(text); await loadSnapshot(this.requireRoot(), id, this.configDirName);
    await host.withFileMutationQueue(join(catalogPath(this.requireRoot(), this.configDirName), "default.json"), () => writeDefault(this.requireRoot(), this.configDirName, id));
    await this.refreshCompletions(); host.notify(`default: ${id}`, "info");
  }

  async createProfileTool(input: CreateProfileInput, host: SpacesHost): Promise<ToolResult> {
    this.host = host; this.trust(); await this.revalidateRoot();
    if (!host.canConfirmInteractively()) throw new SpaceError("confirmation_required", "create_profile requires interactive confirmation.");
    validateProfileInput(input);
    const pointer = await readDefault(this.root!, this.configDirName);
    const plan = planHash(input, this.root!, this.state, host.isProjectTrusted(), pointer.kind === "absent");
    const message = confirmationText(input, this.root!, this.configDirName, pointer.kind === "absent");
    if (!await host.confirm("Create SPACE", message)) throw new SpaceError("confirmation_declined", "Creation was not confirmed.");
    await this.revalidateRoot(); this.trust();
    const freshPointer = await readDefault(this.root!, this.configDirName);
    if (plan !== planHash(input, this.root!, this.state, host.isProjectTrusted(), freshPointer.kind === "absent")) throw new SpaceError("confirmation_stale", "Creation plan changed during confirmation.");
    const targetPath = join(catalogPath(this.root!, this.configDirName), input.id);
    const snapshot = await host.withFileMutationQueue(targetPath, () => createProfileSpace(this.root!, this.configDirName, input));
    await this.refreshCompletions();
    if (input.activate) {
      try {
        const state = await this.activate(snapshot.snapshot.ref, true);
        return this.toolResult(state, undefined, snapshot.snapshot.ref);
      } catch (error) {
        if (error instanceof SpaceError) return this.toolResult(this.state.status, error.code, snapshot.snapshot.ref);
        throw error;
      }
    }
    return this.toolResult(this.state.status, undefined, snapshot.snapshot.ref);
  }

  async activateSpaceTool(input: ActivateSpaceInput, host: SpacesHost): Promise<ToolResult> {
    this.host = host; this.trust(); await this.revalidateRoot();
    if (!host.canConfirmInteractively()) throw new SpaceError("confirmation_required", "activate_space requires interactive confirmation.");
    const id = parseSpaceId(input.id);
    const snapshot = await loadSnapshot(this.root!, id, this.configDirName);
    const plan = activationPlan(snapshot.ref, this.root!, this.state, host.isProjectTrusted());
    const current = effectiveRef(this.state);
    const recovery = this.state.status === "activating" || this.state.status === "failed" ? this.state.recovery : current;
    const lines = [`workspace: ${this.root}`, `id: ${id}`, `name: ${snapshot.manifest.name}`, `description: ${snapshot.manifest.description}`, `destination: ${catalogPath(this.root!, this.configDirName)}/${id}`, `current: ${current?.id ?? "base"}`, `current digest: ${current?.digest ?? "none"}`, `digest: ${snapshot.digest}`, `recovery: ${recovery?.id ?? "base"}`, "Step Code will reload resources; verification happens afterward.", "Baseline skills and context remain additive."];
    lines.push(`AGENTS.md preview:\n${snapshot.agentsMdText.slice(0, 1000)}`, `AGENTS.md bytes: ${snapshot.agentsMdBytes.length}`);
    for (const skill of snapshot.skills) lines.push(`skill: ${skill.name} - ${skill.description}`, `source: ${skill.skillFilePath}`);
    if (!await host.confirm("Activate SPACE", lines.join("\n"))) throw new SpaceError("confirmation_declined", "Activation was not confirmed.");
    await this.revalidateRoot(); this.trust();
    if (plan !== activationPlan(snapshot.ref, this.root!, this.state, host.isProjectTrusted())) throw new SpaceError("confirmation_stale", "SPACE state changed during confirmation.");
    const fresh = await loadSnapshot(this.root!, id, this.configDirName, snapshot.digest);
    const state = await this.activate(fresh.ref, true);
    return this.toolResult(state, undefined, fresh.ref);
  }

  async spaceStatusTool(host: SpacesHost): Promise<ToolResult> {
    this.host = host; await this.revalidateRoot();
    if (this.state.status === "failed") {
      return this.toolResult("failed", this.state.error.code, this.state.target, "unverified");
    }
    if (this.state.status === "activating" && this.state.apply === "queued") {
      return this.toolResult("activating", undefined, this.state.target, "unverified");
    }
    const ref = effectiveRef(this.state);
    let disk: "valid" | "invalid" | "not_checked" = "not_checked";
    if (!host.isProjectTrusted() && ref) {
      this.failTrust(true);
      return this.toolResult("failed", "project_untrusted", ref, "unverified");
    }
    if (host.isProjectTrusted() && ref) {
      try { await loadSnapshot(this.root!, ref.id, this.configDirName, ref.digest); disk = "valid"; }
    catch (error) {
      disk = "invalid";
      this.fail(error);
      return this.toolResult("failed", error instanceof SpaceError ? error.code : "snapshot_mismatch", ref, "unverified", disk);
    }
    }
    if (!this.turnCache || this.turnCache.stateKey !== this.cacheKey(ref) || this.turnCache.digest !== (ref?.digest ?? null)) {
      return this.toolResult(this.state.status, "verification_cache_unavailable", ref, "unverified", disk);
    }
    const result = await this.verify(ref, this.turnCache.promptOptions, undefined, this.turnCache.promptHasSpaceBlock);
    if (this.state.status === "activating" && this.state.apply === "queued") {
      return this.toolResult("activating", undefined, ref, "unverified", disk);
    }
    await this.persistVerification(ref, result);
    const loadedSkills = result.verified ? result.loadedSpaceSkills.map(skill => skill.name) : undefined;
    return this.toolResult(result.verified ? this.state.status : "failed", result.verified ? undefined : result.code, ref, result.verified ? "verified" : "unverified", disk, loadedSkills);
  }

  clearTurnCache(): void { this.turnCache = null; }

  toolError(error: unknown): ToolResult {
    const code = error instanceof SpaceError ? error.code : "space_unavailable";
    const ref = this.state.status === "active" ? this.state.current : this.state.status === "activating" || this.state.status === "failed" ? this.state.target : null;
    return this.toolResult(this.state.status, code, ref);
  }

  async beforeTree(event: { preparation: { targetId: string } }, host: SpacesHost): Promise<{ cancel: boolean }> {
    this.host = host;
    await this.revalidateRoot();
    const selected = selectNewestSpaceEntry(host.getBranch(event.preparation.targetId));
    const decoded = selected.found ? decodeSessionEntry(selected.value, this.requireRoot()) : { kind: "none" as const };
    if (decoded.kind === "fail_closed") { host.notify("tree_space_state_change", "warning"); return { cancel: true }; }
    const next = decoded.kind === "restored" ? decoded.state : decoded.kind === "none" || decoded.kind === "foreign_workspace" || decoded.kind === "legacy" ? INACTIVE : this.state;
    if (!statesEquivalent(this.state, next)) {
      host.notify("tree_space_state_change: Deactivate the SPACE or start a new session before navigating.", "warning");
      return { cancel: true };
    }
    return { cancel: false };
  }

  async afterTree(event: { newLeafId: string }, host: SpacesHost): Promise<void> {
    this.host = host;
    await this.revalidateRoot();
    const selected = selectNewestSpaceEntry(host.getBranch(event.newLeafId));
    const decoded = selected.found ? decodeSessionEntry(selected.value, this.requireRoot()) : { kind: "none" as const };
    if (decoded.kind === "restored") this.state = decoded.state;
    else if (decoded.kind === "none" || decoded.kind === "foreign_workspace") this.state = INACTIVE;
    else if (decoded.kind === "fail_closed") this.state = { status: "failed", operationId: newOperation(), target: null, recovery: null, error: { code: "invalid_space_state", message: "Newest SPACE session state is malformed or from a future schema." } };
    else if (decoded.kind === "legacy") this.state = INACTIVE;
    this.turnCache = null; await this.refreshCompletions();
  }

  private toolResult(state: ToolResult["details"]["state"], code: ToolResult["details"]["code"], ref: SpaceRef | null, verification?: "verified" | "unverified", disk: "valid" | "invalid" | "not_checked" = "not_checked", loadedSkills?: readonly string[]): ToolResult {
    const current = this.state.status === "active" ? this.state.current : null;
    const details: ToolResult["details"] = {
      state, currentId: current?.id ?? null, targetId: ref?.id ?? null, digest: ref?.digest ?? null,
      operationId: this.state.status === "activating" || this.state.status === "failed" ? this.state.operationId : null,
      recoveryId: this.state.status === "activating" || this.state.status === "failed" ? this.state.recovery?.id ?? null : this.state.previous?.id ?? null,
      loadedSpaceSkills: verification === "verified" ? loadedSkills ?? (this.turnCache?.promptOptions.skills ?? []).filter(s => s.filePath && this.root && (s.filePath === catalogPath(this.root, this.configDirName) || s.filePath.startsWith(`${catalogPath(this.root, this.configDirName)}/`))).map(s => s.name) : [],
      residualSpaceSkills: this.residual, disk,
      ...(verification ? { verification } : {}), ...(code ? { code } : {}),
    };
    return { content: [{ type: "text", text: JSON.stringify(details) }], details, ...(code ? { isError: true } : {}) };
  }
}

function clonePromptOptions(options: PromptOptionsView | undefined): PromptOptionsView {
  if (!options || !Array.isArray(options.skills)) return {};
  return {
    skills: options.skills.map(skill => ({
      name: skill.name,
      description: skill.description,
      ...(typeof skill.filePath === "string" ? { filePath: skill.filePath } : {}),
      ...(typeof skill.baseDir === "string" ? { baseDir: skill.baseDir } : {}),
    })),
  };
}

function validateProfileInput(input: CreateProfileInput): void {
  parseSpaceId(input.id);
  if (!input.name.trim() || input.name.length > 200 || input.description.length > 2000 || !input.agentsMd.trim() || input.skills.length < 1 || input.skills.length > 100) throw new SpaceError("invalid_manifest", "Profile input is invalid.");
  const names = new Set<string>();
  for (const skill of input.skills) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || skill.name.length > 64 || !skill.description.trim() || skill.description.length > 1024 || !skill.instructions.trim()) throw new SpaceError("invalid_skill", "Skill input is invalid.");
    if (names.has(skill.name)) throw new SpaceError("duplicate_skill_name", "Duplicate skill name.");
    names.add(skill.name);
  }
}
function planHash(input: CreateProfileInput, root: string, state: ActiveSpaceState, trusted: boolean, defaultAbsent: boolean): string { return JSON.stringify({ input, root, state, trusted, defaultAbsent }); }
function activationPlan(ref: SpaceRef, root: string, state: ActiveSpaceState, trusted: boolean): string { return JSON.stringify({ ref, root, state, trusted }); }
function confirmationText(input: CreateProfileInput, root: string, configDirName: string, defaultAbsent: boolean): string {
  const destination = `${root}/${configDirName}/spaces/${input.id}`;
  const lines = [`workspace: ${root}`, `id: ${input.id}`, `name: ${input.name}`, `description: ${input.description}`, `destination: ${destination}`, `AGENTS.md preview:\n${input.agentsMd.slice(0, 1000)}`, `AGENTS.md bytes: ${Buffer.byteLength(input.agentsMd)}`, `default: ${defaultAbsent ? "will be set to this SPACE" : "existing pointer will not change"}`, `activation: ${input.activate ? "queued after creation, with recovery as rollback" : "not activated"}`];
  for (const skill of input.skills) lines.push(`skill: ${skill.name} - ${skill.description}`, `instructions: supplied inline, ${Buffer.byteLength(skill.instructions)} bytes`, `source: inline create_profile input`, `destination: ${destination}/skills/${skill.name}/SKILL.md`);
  return lines.join("\n");
}
