import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SpacesHost } from "../src/host";
import { loadSnapshot } from "../src/catalog";
import { SpaceRuntime } from "../src/runtime";
import { parseCreateArgs } from "../src/commands";
import { asOperationId, asSpaceId, asWorkspaceRoot, type ActiveSpaceState, type PromptOptionsView, type SpaceSessionEntry } from "../src/types";

let root: string;
let ws: ReturnType<typeof asWorkspaceRoot>;
let source: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "spaces-runtime-")); ws = asWorkspaceRoot(root); source = join(root, "skills");
  await mkdir(join(source, "alpha"), { recursive: true });
  await writeFile(join(source, "alpha/SKILL.md"), "---\nname: alpha\ndescription: Alpha skill\n---\nAlpha body\n");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function fake(trusted = true) {
  const entries: SpaceSessionEntry[] = [];
  const notices: string[] = [];
  const queued: string[] = [];
  let reloads = 0, reloadFailure = false, queueFailure = false, confirmResult = true, hasUI = true, appendFailure = false, promptOptionReads = 0;
  let selectHandler: (title: string, options: string[]) => Promise<string | undefined> = async () => undefined;
  let inputHandler: (title: string, placeholder?: string) => Promise<string | undefined> = async () => undefined;
  const inputQueue: ((title: string, placeholder?: string) => Promise<string | undefined>)[] = [];
  let editorHandler: (title: string, prefill?: string) => Promise<string | undefined> = async () => undefined;
  let confirmHandler: (title: string, message: string) => Promise<boolean> = async () => confirmResult;
  const confirmations: { title: string; message: string }[] = [];
  let promptOptions: PromptOptionsView | undefined = { skills: [] };
  const branches = new Map<string, readonly unknown[]>();
  const host: SpacesHost = {
    cwd: root, isProjectTrusted: () => trusted, canConfirmInteractively: () => hasUI,
    getBranch: id => id ? branches.get(id) ?? [] : entries.map(data => ({ type: "custom", customType: "stepcode.spaces", data })),
    appendSpaceEntry: entry => { if (appendFailure) throw new Error("append"); entries.push(entry); }, queueApply: id => { if (queueFailure) throw new Error("queue"); queued.push(id); },
    reload: async () => { reloads++; if (reloadFailure) throw new Error("reload"); },
    getPromptOptions: () => { promptOptionReads++; return promptOptions; }, getSystemPrompt: () => "base prompt",
    select: (title, options) => selectHandler(title, options), input: (title, placeholder) => inputQueue.shift()?.(title, placeholder) ?? inputHandler(title, placeholder), editor: (title, prefill) => editorHandler(title, prefill),
    confirm: (title, message) => { confirmations.push({ title, message }); return confirmHandler(title, message); },
    notify: message => notices.push(message), withFileMutationQueue: async (_path, work) => work(),
  };
  return {
    host, entries, notices, queued, branches, confirmations,
    setTrusted: (v: boolean) => { trusted = v; }, setHasUI: (v: boolean) => { hasUI = v; },
    setPromptOptions: (v: PromptOptionsView | undefined) => { promptOptions = v; }, setQueueFailure: (v: boolean) => { queueFailure = v; },
    setReloadFailure: (v: boolean) => { reloadFailure = v; }, setAppendFailure: (v: boolean) => { appendFailure = v; },
    setConfirm: (v: boolean) => { confirmResult = v; }, setConfirmHandler: (handler: typeof confirmHandler) => { confirmHandler = handler; },
    setSelect: (handler: typeof selectHandler) => { selectHandler = handler; },
    setInputs: (handlers: typeof inputHandler[]) => { inputQueue.push(...handlers); },
    setEditor: (handler: typeof editorHandler) => { editorHandler = handler; },
    reloads: () => reloads, promptReads: () => promptOptionReads,
  };
}

const event = { reason: "startup" } as const;
function hostSkills(snapshot: { skills: readonly { name: string; description: string; skillFilePath: string; baseDir: string }[] }) {
  return snapshot.skills.map(skill => ({ name: skill.name, description: skill.description, filePath: skill.skillFilePath, baseDir: skill.baseDir }));
}
async function createAndActivate(host: SpacesHost, runtime: SpaceRuntime) {
  await runtime.handleSpaceCommand("create alpha --agents AGENTS.md --skills skills", host);
  await runtime.handleSpaceCommand("alpha", host);
}

async function applyAndVerify(f: ReturnType<typeof fake>, runtime: SpaceRuntime, id = "alpha") {
  const snapshot = await loadSnapshot(ws, asSpaceId(id), ".stepcode");
  f.setPromptOptions({ skills: hostSkills(snapshot) });
  await runtime.handleApplyCommand(f.queued.at(-1)!, f.host);
  return runtime.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: { skills: hostSkills(snapshot) } }, f.host);
}

describe("runtime", () => {
  it("starts inactive and untrusted without reading or writing local state", async () => {
    const f = fake(false); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host);
    expect(f.entries).toHaveLength(0);
    expect(f.notices.join("\n")).toContain("project_untrusted");
    expect(runtime.completions("")?.map(x => x.value)).toEqual(["create", "default", "status", "retry", "previous", "deactivate"]);
    await expect(runtime.handleSpaceCommand("default", f.host)).rejects.toMatchObject({ code: "project_untrusted" });
  });
  it("creates, queues activation, verifies with loaded metadata, and injects once", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host);
    await writeFile(join(root, "AGENTS.md"), "# Alpha marker\n");
    await createAndActivate(f.host, runtime);
    expect(f.queued).toHaveLength(1);
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "activating", apply: "queued" });
    const snapshot = await import("../src/catalog").then(c => c.loadSnapshot(ws, asSpaceId("alpha"), ".stepcode"));
    f.setPromptOptions({ skills: hostSkills(snapshot) });
    await runtime.handleApplyCommand(f.queued[0]!, f.host);
    expect(f.reloads()).toBe(1);
    const prompt = await runtime.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: { skills: hostSkills(snapshot) } }, f.host);
    expect(prompt.systemPrompt.match(/Alpha marker/g)).toHaveLength(1);
    expect(f.entries.at(-1)?.state.status).toBe("active");
    await runtime.handleSpaceCommand("alpha", f.host);
    expect(f.queued).toHaveLength(1);
  });
  it("restores recovery after queue failure without reload", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await runtime.handleSpaceCommand("create alpha --agents AGENTS.md --skills skills", f.host);
    const snapshot = await import("../src/catalog").then(c => c.loadSnapshot(ws, asSpaceId("alpha"), ".stepcode"));
    await runtime.handleSpaceCommand("alpha", f.host); await runtime.handleApplyCommand(f.queued[0]!, f.host);
    f.setPromptOptions({ skills: hostSkills(snapshot) }); await runtime.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: { skills: hostSkills(snapshot) } }, f.host);
    f.setQueueFailure(true);
    await expect(runtime.handleSpaceCommand("deactivate", f.host)).rejects.toMatchObject({ code: "queue_failed" });
    expect(f.reloads()).toBe(1);
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "active", current: { id: "alpha" }, previous: null });
  });
  it("fails closed on metadata mismatch and never injects AGENTS.md", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# Secret marker\n");
    await createAndActivate(f.host, runtime); await runtime.handleApplyCommand(f.queued[0]!, f.host);
    f.setPromptOptions({ skills: [] });
    const prompt = await runtime.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: { skills: [] } }, f.host);
    expect(prompt.systemPrompt).toBe("base");
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "failed", error: { code: "skill_metadata_mismatch" } });
  });
  it("activates a valid workspace default during startup without queuing", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await runtime.handleSpaceCommand("create alpha --agents AGENTS.md --skills skills", f.host);
    const resumed = new SpaceRuntime(".stepcode"); await resumed.startSession(event, { ...f.host, getBranch: () => [] });
    expect(f.queued).toHaveLength(0);
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "activating", apply: "applying", target: { id: "alpha" } });
    expect((await resumed.discoverResources({ reason: "startup", cwd: root }, f.host)).skillPaths).toHaveLength(1);
  });
  it("fails closed for malformed newest schema without default fallback", async () => {
    const f = fake(); f.branches.set("bad", [{ type: "custom", customType: "stepcode.spaces", data: { schemaVersion: 2, workspaceRoot: root, state: {} } }]);
    const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession({ reason: "resume" }, { ...f.host, getBranch: () => f.branches.get("bad")! });
    expect(f.entries).toHaveLength(0);
    expect(f.notices).toContain("invalid_space_state");
    await runtime.handleSpaceCommand("status", f.host);
    expect(f.notices.join("\n")).toContain("failed");
  });
  it("requires UI confirmation and revalidates the plan", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host);
    f.setHasUI(false);
    await expect(runtime.createProfileTool({ id: asSpaceId("tool"), name: "Tool", description: "", agentsMd: "# A", skills: [{ name: "alpha", description: "Alpha", instructions: "Body" }], activate: false }, f.host)).rejects.toMatchObject({ code: "confirmation_required" });
    expect(f.entries).toHaveLength(1);
    f.setHasUI(true);
    f.setConfirm(false);
    await expect(runtime.createProfileTool({ id: asSpaceId("tool"), name: "Tool", description: "", agentsMd: "# A", skills: [{ name: "alpha", description: "Alpha", instructions: "Body" }], activate: false }, f.host)).rejects.toMatchObject({ code: "confirmation_declined" });
    expect(f.notices.join("\n")).not.toContain("created tool");
  });
  it("hot reloads AGENTS-only edits and requires retry for skill edits", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# Before\n");
    await createAndActivate(f.host, runtime); await runtime.handleApplyCommand(f.queued[0]!, f.host);
    const catalog = await import("../src/catalog");
    const snapshot = await catalog.loadSnapshot(ws, asSpaceId("alpha"), ".stepcode");
    f.setPromptOptions({ skills: hostSkills(snapshot) });
    await runtime.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: { skills: hostSkills(snapshot) } }, f.host);
    await writeFile(join(root, ".stepcode/spaces/alpha/AGENTS.md"), "# After\n");
    const changed = await runtime.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: { skills: hostSkills(snapshot) } }, f.host);
    expect(changed.systemPrompt).toContain("# After");
    await writeFile(join(root, ".stepcode/spaces/alpha/skills/alpha/SKILL.md"), "---\nname: alpha\ndescription: Changed\n---\n");
    const stale = await runtime.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: { skills: hostSkills(snapshot) } }, f.host);
    expect(stale.systemPrompt).toBe("base");
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "failed", error: { code: "snapshot_mismatch" } });
  });
  it("reports residual loaded skills when disk validation fails", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await createAndActivate(f.host, runtime); await applyAndVerify(f, runtime);
    await rm(join(root, ".stepcode/spaces/alpha"), { recursive: true, force: true });
    const options = { skills: [{ name: "alpha", description: "Alpha skill", filePath: join(root, ".stepcode/spaces/alpha/skills/alpha/SKILL.md"), baseDir: join(root, ".stepcode/spaces/alpha/skills/alpha") }] };
    f.setPromptOptions(options);
    const prompt = await runtime.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: options }, f.host);
    expect(prompt.systemPrompt).toBe("base");
    await runtime.handleSpaceCommand("status", f.host);
    expect(f.notices.at(-1)).toContain("residual skills: alpha");
  });
  it("space_status uses the current-turn cache and reports unverified without one", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host);
    expect((await runtime.spaceStatusTool(f.host)).details).toMatchObject({ verification: "unverified", code: "verification_cache_unavailable" });
    await writeFile(join(root, "AGENTS.md"), "# A\n"); await createAndActivate(f.host, runtime); await runtime.handleApplyCommand(f.queued[0]!, f.host);
    const snapshot = await import("../src/catalog").then(c => c.loadSnapshot(ws, asSpaceId("alpha"), ".stepcode"));
    f.setPromptOptions({ skills: hostSkills(snapshot) });
    const resumed = new SpaceRuntime(".stepcode");
    await resumed.startSession({ reason: "reload" }, f.host);
    await resumed.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: { skills: hostSkills(snapshot) } }, f.host);
    const result = await resumed.spaceStatusTool(f.host);
    expect(result.details).toMatchObject({ state: "active", verification: "verified", loadedSpaceSkills: ["alpha"], residualSpaceSkills: [] });
    resumed.clearTurnCache();
    expect((await resumed.spaceStatusTool(f.host)).details.verification).toBe("unverified");
  });
  it("cancels tree navigation when SPACE state changes", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode"); await runtime.startSession(event, f.host);
    const other: SpaceSessionEntry = { schemaVersion: 2, workspaceRoot: ws, state: { status: "active", current: { workspaceRoot: ws, id: asSpaceId("other"), digest: "a".repeat(64) as never }, previous: null } };
    f.branches.set("other", [{ type: "custom", customType: "stepcode.spaces", data: other }]);
    expect(await runtime.beforeTree({ preparation: { targetId: "other" } }, f.host)).toEqual({ cancel: true });
    expect(await runtime.beforeTree({ preparation: { targetId: "missing" } }, f.host)).toEqual({ cancel: false });
  });
  it("includes AGENTS.md preview in agent activation confirmation", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# Activation preview marker\n");
    await runtime.handleSpaceCommand("create alpha --agents AGENTS.md --skills skills", f.host);
    const result = await runtime.activateSpaceTool({ id: asSpaceId("alpha") }, f.host);
    expect(result.details.state).toBe("activating");
    expect(f.confirmations.at(-1)?.message).toContain("Activation preview marker");
    expect(f.confirmations.at(-1)?.message).toContain("AGENTS.md bytes:");
  });
  it("reports queued and failed tool states without inventing cache failures", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await createAndActivate(f.host, runtime);
    expect((await runtime.spaceStatusTool(f.host)).details).toMatchObject({ state: "activating", verification: "unverified" });
    expect((await runtime.spaceStatusTool(f.host)).details.code).toBeUndefined();
    await runtime.handleApplyCommand(f.queued[0]!, f.host);
    f.setPromptOptions({ skills: [] });
    await runtime.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: { skills: [] } }, f.host);
    expect((await runtime.spaceStatusTool(f.host)).details).toMatchObject({ state: "failed", code: "skill_metadata_mismatch" });
  });
  it("rejects a changed target before apply reloads", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await createAndActivate(f.host, runtime);
    await writeFile(join(root, ".stepcode/spaces/alpha/skills/alpha/SKILL.md"), "---\nname: alpha\ndescription: Changed before apply\n---\n");
    await expect(runtime.handleApplyCommand(f.queued[0]!, f.host)).rejects.toMatchObject({ code: "snapshot_mismatch" });
    expect(f.reloads()).toBe(0);
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "failed", error: { code: "snapshot_mismatch" } });
  });
  it("does not touch a symlinked catalog in an untrusted workspace", async () => {
    const outside = join(root, "outside"); await mkdir(outside);
    await symlink(outside, join(root, ".stepcode"));
    const f = fake(false); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host);
    for (const command of ["default", "default --clear", "create alpha --agents AGENTS.md --skills skills", "alpha"]) {
      await expect(runtime.handleSpaceCommand(command, f.host)).rejects.toMatchObject({ code: "project_untrusted" });
    }
    expect(f.entries).toHaveLength(0);
    expect(runtime.completions("")?.map(item => item.value)).toEqual(["create", "default", "status", "retry", "previous", "deactivate"]);
  });
  it("drops project completions immediately when trust is lost", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await runtime.handleSpaceCommand("create alpha --agents AGENTS.md --skills skills", f.host);
    expect(runtime.completions("alpha")?.map(item => item.value)).toEqual(["alpha"]);
    f.setTrusted(false);
    expect(runtime.completions("alpha")).toBeNull();
    expect(runtime.completions("")?.map(item => item.value)).toEqual(["create", "default", "status", "retry", "previous", "deactivate"]);
  });
  it("distinguishes absent, malformed, and unavailable defaults", async () => {
    const absent = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, absent.host);
    expect(absent.entries.at(-1)?.state).toEqual({ status: "inactive", previous: null });
    await mkdir(join(root, ".stepcode/spaces"), { recursive: true });
    await writeFile(join(root, ".stepcode/spaces/default.json"), "bad");
    const invalid = fake(); const invalidRuntime = new SpaceRuntime(".stepcode");
    await invalidRuntime.startSession(event, { ...invalid.host, getBranch: () => [] });
    expect(invalid.entries.at(-1)?.state.status).toBe("inactive");
    expect(invalid.notices).toContain("invalid_default");
    await writeFile(join(root, ".stepcode/spaces/default.json"), JSON.stringify({ schemaVersion: 1, defaultSpaceId: "missing" }));
    const unavailable = fake(); const unavailableRuntime = new SpaceRuntime(".stepcode");
    await unavailableRuntime.startSession(event, { ...unavailable.host, getBranch: () => [] });
    expect(unavailable.entries.at(-1)?.state.status).toBe("inactive");
    expect(unavailable.notices).toContain("default_unavailable");
  });
  it("recovers an interrupted queued activation without applying its target", async () => {
    const f = fake();
    const queuedState: SpaceSessionEntry = { schemaVersion: 2, workspaceRoot: ws, state: { status: "activating", operationId: asOperationId("lost"), target: { workspaceRoot: ws, id: asSpaceId("alpha"), digest: "a".repeat(64) as never }, recovery: null, apply: "queued" } };
    f.branches.set("resume", [{ type: "custom", customType: "stepcode.spaces", data: queuedState }]);
    const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession({ reason: "resume" }, { ...f.host, getBranch: () => f.branches.get("resume")! });
    expect(f.entries.at(-1)?.state).toEqual({ status: "inactive", previous: null });
    expect(f.queued).toEqual([]);
    expect(f.notices).toContain("activation_interrupted");
  });
  it("verifies startup default activation with command metadata without queuing", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# Default\n");
    await runtime.handleSpaceCommand("create alpha --agents AGENTS.md --skills skills", f.host);
    const snapshot = await loadSnapshot(ws, asSpaceId("alpha"), ".stepcode");
    const resumed = new SpaceRuntime(".stepcode");
    await resumed.startSession(event, { ...f.host, getBranch: () => [] });
    f.setPromptOptions({ skills: hostSkills(snapshot) });
    await resumed.handleSpaceCommand("status", f.host);
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "active", current: { id: "alpha" } });
    expect(f.queued).toHaveLength(0);
    expect(f.notices.join("\n")).toContain("default: alpha");
  });
  it("persists reload failure and retries with the same operation id", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await runtime.handleSpaceCommand("create alpha --agents AGENTS.md --skills skills", f.host);
    await runtime.handleSpaceCommand("alpha", f.host);
    const operationId = f.queued[0]!;
    f.setReloadFailure(true);
    await expect(runtime.handleApplyCommand(operationId, f.host)).rejects.toMatchObject({ code: "reload_failed" });
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "failed", operationId: asOperationId(operationId), error: { code: "reload_failed" } });
    f.setReloadFailure(false);
    await runtime.handleSpaceCommand("retry", f.host);
    expect(f.queued).toEqual([operationId, operationId]);
  });
  it("fails closed when trust is lost and never injects local instructions", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# Secret\n");
    await createAndActivate(f.host, runtime); await applyAndVerify(f, runtime);
    f.setTrusted(false);
    const prompt = await runtime.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: { skills: [] } }, f.host);
    expect(prompt.systemPrompt).toBe("base");
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "failed", error: { code: "project_untrusted" } });
  });
  it("creates from a tool only after detailed confirmation and without command-only APIs", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host);
    const reads = f.promptReads();
    const result = await runtime.createProfileTool({
      id: asSpaceId("tool"), name: "Tool", description: "Tool profile", agentsMd: "# TOOL_PREVIEW\n\nPrivate instructions.",
      skills: [{ name: "alpha", description: "Alpha skill", instructions: "Secret skill body" }], activate: false,
    }, f.host);
    expect(result.details).toMatchObject({ state: "inactive", targetId: "tool", disk: "not_checked" });
    expect(f.confirmations).toHaveLength(1);
    expect(f.confirmations[0]!.message).toContain("TOOL_PREVIEW");
    expect(f.confirmations[0]!.message).toContain(join(root, ".stepcode/spaces/tool"));
    expect(f.confirmations[0]!.message).toContain("alpha");
    expect(f.confirmations[0]!.message).toContain("default: will be set");
    expect(result.content[0]!.text).not.toContain("Secret skill body");
    expect(f.promptReads()).toBe(reads);
    expect(f.reloads()).toBe(0);
  });
  it("fails closed for non-UI activation tools and stale creation confirmations", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host);
    f.setHasUI(false);
    await expect(runtime.activateSpaceTool({ id: asSpaceId("alpha") }, f.host)).rejects.toMatchObject({ code: "confirmation_required" });
    expect(f.entries).toHaveLength(1);
    await writeFile(join(root, "AGENTS.md"), "# A\n");
    await runtime.handleSpaceCommand("create alpha --agents AGENTS.md --skills skills", f.host);
    f.setHasUI(true); f.setConfirm(false);
    await expect(runtime.activateSpaceTool({ id: asSpaceId("alpha") }, f.host)).rejects.toMatchObject({ code: "confirmation_declined" });
    const input = { id: asSpaceId("stale"), name: "Stale", description: "", agentsMd: "# A", skills: [{ name: "alpha", description: "Alpha", instructions: "Body" }], activate: false };
    f.setConfirmHandler(async () => { input.name = "Changed"; return true; });
    await expect(runtime.createProfileTool(input, f.host)).rejects.toMatchObject({ code: "confirmation_stale" });
    await expect(loadSnapshot(ws, asSpaceId("stale"), ".stepcode")).rejects.toMatchObject({ code: "space_unavailable" });
  });
  it("keeps created SPACE identity when post-create activation rejects", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await runtime.handleSpaceCommand("create alpha --agents AGENTS.md --skills skills", f.host);
    await runtime.handleSpaceCommand("alpha", f.host);
    const result = await runtime.createProfileTool({
      id: asSpaceId("beta"), name: "Beta", description: "", agentsMd: "# B",
      skills: [{ name: "alpha", description: "Alpha", instructions: "Body" }], activate: true,
    }, f.host);
    expect(result.details).toMatchObject({ state: "activating", targetId: "beta", code: "switch_in_progress" });
    expect((await loadSnapshot(ws, asSpaceId("beta"), ".stepcode")).manifest.id).toBe("beta");
  });
  it("runs the interactive editor and discovered-skill picker", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host);
    f.setInputs([
      async () => "Interactive", async () => "Picked profile", async () => "skills",
    ]);
    f.setEditor(async () => "# Interactive marker\n");
    f.setSelect(async (title, options) => {
      if (title === "Add another skill source?") return "Finish";
      if (title === "Select skills to copy") return options.find(option => option.startsWith("alpha:")) ?? "Finish";
      if (title.startsWith("Selected skills:")) return "Create";
      return undefined;
    });
    await runtime.handleSpaceCommand("create interactive", f.host);
    const snapshot = await loadSnapshot(ws, asSpaceId("interactive"), ".stepcode");
    expect(snapshot.skills.map(skill => skill.name)).toEqual(["alpha"]);
    expect(snapshot.agentsMdText).toContain("Interactive marker");
    expect(f.entries.at(-1)?.state.status).toBe("inactive");
  });
  it("parses repeatable skills and quoted values while rejecting duplicate singular flags", () => {
    const parsed = parseCreateArgs("frontend --agents 'my agents.md' --skills one --skills two --name 'Front End' --description 'UI work'");
    expect(parsed).toMatchObject({ interactive: false, input: { agentsPath: "my agents.md", skillSources: ["one", "two"], name: "Front End", description: "UI work" } });
    expect(() => parseCreateArgs("frontend --agents a --agents b --skills s")).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
    expect(() => parseCreateArgs("frontend --agents --skills s")).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
    expect(parseCreateArgs("frontend --agents a --skills s --description ''")).toMatchObject({ interactive: false, input: { description: "" } });
  });
  it("sets and clears defaults without activating and refreshes completion diagnostics", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await runtime.handleSpaceCommand("create alpha --agents AGENTS.md --skills skills", f.host);
    await runtime.handleSpaceCommand("create beta --agents AGENTS.md --skills skills", f.host);
    await runtime.handleSpaceCommand("default beta", f.host);
    expect(f.entries.at(-1)?.state.status).toBe("inactive");
    expect(runtime.completions("b")?.map(item => item.value)).toEqual(["beta"]);
    const spaces = join(root, ".stepcode/spaces"); const backup = join(root, "spaces-backup"); const outside = join(root, "outside");
    await mkdir(outside); await rename(spaces, backup); await symlink(outside, spaces);
    await runtime.handleSpaceCommand("default", f.host).catch(() => {});
    await runtime.handleSpaceCommand("", f.host).catch(() => {});
    expect(runtime.completions("")?.map(item => item.value)).toEqual(["create", "default", "status", "retry", "previous", "deactivate"]);
    await runtime.handleSpaceCommand("status", f.host);
    expect(f.notices.join("\n")).toContain("completion_catalog_unavailable");
    await rm(spaces); await rename(backup, spaces);
    await runtime.handleSpaceCommand("", f.host);
    await runtime.handleSpaceCommand("status", f.host);
    expect(f.notices.at(-1)).not.toContain("completion_catalog_unavailable");
    await runtime.handleSpaceCommand("default --clear", f.host);
    expect(f.entries.at(-1)?.state.status).toBe("inactive");
  });
  it("retries skill drift with the same operation id and adopts the new digest", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await createAndActivate(f.host, runtime); await applyAndVerify(f, runtime);
    await writeFile(join(root, ".stepcode/spaces/alpha/skills/alpha/SKILL.md"), "---\nname: alpha\ndescription: New description\n---\n");
    const failed = await runtime.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: { skills: [] } }, f.host);
    expect(failed.systemPrompt).toBe("base");
    const failedState = f.entries.at(-1)!.state;
    expect(failedState).toMatchObject({ status: "failed", error: { code: "snapshot_mismatch" } });
    if (failedState.status !== "failed") throw new Error("expected failure");
    await runtime.handleSpaceCommand("retry", f.host);
    expect(f.queued.at(-1)).toBe(failedState.operationId);
    await applyAndVerify(f, runtime);
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "active", current: { id: "alpha" } });
    await runtime.handleSpaceCommand("status", f.host);
    expect(f.notices.at(-1)).toContain("reload required: no");
  });
  it("allows an untrusted null-target deactivation to verify as inactive", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await createAndActivate(f.host, runtime); await applyAndVerify(f, runtime);
    f.setTrusted(false);
    await runtime.handleSpaceCommand("deactivate", f.host);
    await runtime.handleApplyCommand(f.queued.at(-1)!, f.host);
    const resumed = new SpaceRuntime(".stepcode");
    await resumed.startSession({ reason: "reload" }, f.host);
    expect(f.notices).not.toContain("project_untrusted");
    f.setPromptOptions({ skills: [] });
    await resumed.handleSpaceCommand("status", f.host);
    expect(f.entries.at(-1)?.state).toEqual({ status: "inactive", previous: { workspaceRoot: ws, id: asSpaceId("alpha"), digest: expect.any(String) } });
    expect(f.notices.at(-1)).not.toContain("project_untrusted");
  });
  it("recovers an untrusted interrupted null-target deactivation without a trust error", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await createAndActivate(f.host, runtime); await applyAndVerify(f, runtime);
    f.setTrusted(false);
    await runtime.handleSpaceCommand("deactivate", f.host);
    const resumed = new SpaceRuntime(".stepcode");
    await resumed.startSession({ reason: "resume" }, f.host);
    expect(f.entries.at(-1)?.state).toEqual({ status: "inactive", previous: { workspaceRoot: ws, id: asSpaceId("alpha"), digest: expect.any(String) } });
    expect(f.notices).toContain("activation_interrupted");
    expect(f.notices).not.toContain("project_untrusted");
  });
  it("treats legacy tree state as base and fails closed after malformed navigation", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode"); await runtime.startSession(event, f.host);
    f.branches.set("legacy", [{ type: "custom", customType: "stepcode.spaces", data: { schemaVersion: 1 } }]);
    expect(await runtime.beforeTree({ preparation: { targetId: "legacy" } }, f.host)).toEqual({ cancel: false });
    f.branches.set("bad", [{ type: "custom", customType: "stepcode.spaces", data: { schemaVersion: 9, workspaceRoot: root, state: {} } }]);
    expect(await runtime.beforeTree({ preparation: { targetId: "bad" } }, f.host)).toEqual({ cancel: true });
    await runtime.afterTree({ newLeafId: "bad" }, f.host);
    await runtime.handleSpaceCommand("status", f.host);
    expect(f.notices.at(-1)).toContain("state: failed");
    expect(f.notices.at(-1)).toContain("invalid_space_state");
  });
  it("leaves in-memory state unchanged when persistence fails", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await runtime.handleSpaceCommand("create alpha --agents AGENTS.md --skills skills", f.host);
    const count = f.entries.length; f.setAppendFailure(true);
    await expect(runtime.handleSpaceCommand("alpha", f.host)).rejects.toThrow("append");
    expect(f.entries).toHaveLength(count);
    expect(runtime.completions("alpha")?.some(item => item.label.endsWith("(active)"))).toBe(false);
  });
  it("adopts skill edits only through an explicit reload", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await createAndActivate(f.host, runtime); await applyAndVerify(f, runtime);
    await writeFile(join(root, ".stepcode/spaces/alpha/skills/alpha/SKILL.md"), "---\nname: alpha\ndescription: Reloaded\n---\n");
    await runtime.prepareShutdown({ reason: "reload" }, f.host);
    const reloaded = new SpaceRuntime(".stepcode");
    await reloaded.startSession({ reason: "reload" }, f.host);
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "activating", apply: "applying" });
    expect((await reloaded.discoverResources({ reason: "reload", cwd: root }, f.host)).skillPaths).toHaveLength(1);
    const snapshot = await loadSnapshot(ws, asSpaceId("alpha"), ".stepcode");
    f.setPromptOptions({ skills: hostSkills(snapshot) });
    await reloaded.handleSpaceCommand("status", f.host);
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "active", current: { digest: snapshot.digest } });
  });
  it("requires retry rather than reload for manifest edits", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await createAndActivate(f.host, runtime); await applyAndVerify(f, runtime);
    const manifestPath = join(root, ".stepcode/spaces/alpha/space.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.name = "Changed manifest";
    await writeFile(manifestPath, JSON.stringify(manifest));
    await runtime.prepareShutdown({ reason: "reload" }, f.host);
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "failed", error: { code: "snapshot_mismatch" } });
    const reloaded = new SpaceRuntime(".stepcode");
    await reloaded.startSession({ reason: "reload" }, f.host);
    expect((await reloaded.discoverResources({ reason: "reload", cwd: root }, f.host)).skillPaths).toEqual([]);
  });
  it("does not hot-reload skill drift when an active session resumes", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await createAndActivate(f.host, runtime); await applyAndVerify(f, runtime);
    await writeFile(join(root, ".stepcode/spaces/alpha/skills/alpha/SKILL.md"), "---\nname: alpha\ndescription: Resumed drift\n---\n");
    const resumed = new SpaceRuntime(".stepcode");
    await resumed.startSession({ reason: "resume" }, f.host);
    expect((await resumed.discoverResources({ reason: "startup", cwd: root }, f.host)).skillPaths).toEqual([]);
    const prompt = await resumed.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: { skills: [] } }, f.host);
    expect(prompt.systemPrompt).toBe("base");
    expect(f.entries.at(-1)?.state).toMatchObject({ status: "failed", error: { code: "snapshot_mismatch" } });
  });
  it("caches only cloneable host skill metadata", async () => {
    const f = fake(); const runtime = new SpaceRuntime(".stepcode");
    await runtime.startSession(event, f.host); await writeFile(join(root, "AGENTS.md"), "# A\n");
    await runtime.handleSpaceCommand("create alpha --agents AGENTS.md --skills skills", f.host);
    await runtime.handleSpaceCommand("alpha", f.host);
    const snapshot = await loadSnapshot(ws, asSpaceId("alpha"), ".stepcode");
    const skill = { ...hostSkills(snapshot)[0]!, load: () => "not cloneable" };
    await runtime.handleApplyCommand(f.queued[0]!, f.host);
    const prompt = await runtime.beforeAgentStart({ systemPrompt: "base", systemPromptOptions: { skills: [skill] } }, f.host);
    expect(prompt.systemPrompt).toContain("# A");
    expect((await runtime.spaceStatusTool(f.host)).details.verification).toBe("verified");
  });
});
