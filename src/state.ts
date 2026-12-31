import { isAbsolute } from "node:path";
import {
  RESERVED_WORDS, asSpaceId, reservedCompletions, type ActiveSpaceState, type CompletionEntry,
  type DecodeResult, type OperationId, type SpaceErrorCode, type SpaceId, type SpaceRef, type TransitionResult, type WorkspaceRoot,
  SpaceError,
} from "./types";

const VALID_ERROR_CODES = new Set([
  "workspace_unresolved", "project_untrusted", "invalid_arguments", "interactive_ui_required", "invalid_space_id", "space_exists",
  "invalid_manifest", "invalid_agents_md", "invalid_skill", "duplicate_skill_name", "skill_limit_exceeded", "skill_too_large",
  "path_escape", "special_file", "snapshot_mismatch", "space_unavailable", "invalid_default", "default_unavailable",
  "pointer_write_failed", "default_write_failed", "completion_catalog_unavailable", "legacy_space_state_ignored", "invalid_space_state",
  "activation_interrupted", "queue_failed", "reload_failed", "discovery_failed", "skill_metadata_mismatch", "unexpected_space_skill",
  "base_resources_unhealthy", "verification_cache_unavailable", "confirmation_required", "confirmation_declined", "switch_in_progress",
  "no_recovery_target", "already_active", "tree_space_state_change", "confirmation_stale", "reload_required", "creation_in_progress",
]);

export function parseSpaceId(value: string): SpaceId {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) || (RESERVED_WORDS as readonly string[]).includes(value)) {
    throw new SpaceError("invalid_space_id", "Invalid SPACE id.");
  }
  return asSpaceId(value);
}

export function selectNewestSpaceEntry(branch: readonly unknown[]): { found: false } | { found: true; value: unknown } {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry: unknown = branch[i];
    if (isRecord(entry) && entry.type === "custom" && entry.customType === "stepcode.spaces") {
      return { found: true, value: entry.data };
    }
  }
  return { found: false };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validId(value: unknown): value is SpaceId {
  return typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && !(RESERVED_WORDS as readonly string[]).includes(value);
}
function validDigest(value: unknown): boolean { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value); }
function validOp(value: unknown): value is OperationId { return typeof value === "string" && value.trim().length > 0; }
function decodeRef(value: unknown, root: string): SpaceRef | null {
  if (!isRecord(value) || Object.keys(value).length !== 3 || value.workspaceRoot !== root || !validId(value.id) || !validDigest(value.digest)) return null;
  return { workspaceRoot: value.workspaceRoot as WorkspaceRoot, id: value.id, digest: value.digest as SpaceRef["digest"] };
}
function sameIdentity(a: SpaceRef | null, b: SpaceRef | null): boolean {
  return a !== null && b !== null && a.workspaceRoot === b.workspaceRoot && a.id === b.id;
}

function sameTarget(a: SpaceRef | null, b: SpaceRef | null): boolean {
  if (a === null || b === null) return a === b;
  return sameIdentity(a, b);
}

export function decodeSessionEntry(value: unknown, currentRoot: WorkspaceRoot): DecodeResult {
  if (!isRecord(value) || typeof value.schemaVersion !== "number") return { kind: "fail_closed", code: "invalid_space_state" };
  if (value.schemaVersion === 1) return { kind: "legacy" };
  if (typeof value.workspaceRoot !== "string" || !isAbsolute(value.workspaceRoot)) return { kind: "fail_closed", code: "invalid_space_state" };
  if (value.workspaceRoot !== currentRoot) return { kind: "foreign_workspace" };
  if (value.schemaVersion !== 2 || !isRecord(value.state) || Object.keys(value).length !== 3) return { kind: "fail_closed", code: "invalid_space_state" };
  const state = value.state;
  const previous = state.previous === null ? null : decodeRef(state.previous, currentRoot);
  const ref = (key: string) => state[key] === null ? null : decodeRef(state[key], currentRoot);
  const hasPrevious = "previous" in state && (state.previous === null || previous !== null);
  const current = ref("current");
  const target = ref("target");
  const recovery = ref("recovery");
  const validCommon = (!("target" in state) || state.target === null || target !== null) && (!("recovery" in state) || state.recovery === null || recovery !== null) && (!("target" in state && "recovery" in state) || !sameIdentity(target, recovery));
  switch (state.status) {
    case "inactive":
      if (!hasPrevious || !validCommon || Object.keys(state).some(k => !["status", "previous"].includes(k))) break;
      return { kind: "restored", state: { status: "inactive", previous } };
    case "active":
      if (!current || !hasPrevious || sameIdentity(current, previous) || Object.keys(state).some(k => !["status", "current", "previous"].includes(k))) break;
      return { kind: "restored", state: { status: "active", current, previous } };
    case "activating":
      if (!validCommon || !("target" in state) || !("recovery" in state) || !validOp(state.operationId) || (state.apply !== "queued" && state.apply !== "applying") || Object.keys(state).some(k => !["status", "operationId", "target", "recovery", "apply"].includes(k))) break;
      return { kind: "restored", state: { status: "activating", operationId: state.operationId, target, recovery, apply: state.apply } };
    case "failed":
      if (!validCommon || !("target" in state) || !("recovery" in state) || !validOp(state.operationId) || !isRecord(state.error) || Object.keys(state.error).length !== 2 || typeof state.error.code !== "string" || !VALID_ERROR_CODES.has(state.error.code) || typeof state.error.message !== "string" || Object.keys(state).some(k => !["status", "operationId", "target", "recovery", "error"].includes(k))) break;
      return { kind: "restored", state: { status: "failed", operationId: state.operationId, target, recovery, error: { code: state.error.code as SpaceErrorCode, message: state.error.message } } };
  }
  return { kind: "fail_closed", code: "invalid_space_state" };
}

export function effectiveRef(state: ActiveSpaceState): SpaceRef | null {
  switch (state.status) {
    case "active": return state.current;
    case "activating": return state.apply === "applying" ? state.target : state.recovery;
    case "inactive": case "failed": return null;
  }
}

function activating(target: SpaceRef | null, recovery: SpaceRef | null, operationId: OperationId): TransitionResult {
  return { kind: "changed", state: { status: "activating", operationId, target, recovery, apply: "queued" } };
}

export function requestActivation(state: ActiveSpaceState, input: { target: SpaceRef | null; operationId: OperationId; explicit: boolean }): TransitionResult {
  const { target, operationId, explicit } = input;
  switch (state.status) {
    case "inactive":
      if (!explicit && target === null) return { kind: "unchanged", state, code: "noop" };
      return activating(target, null, operationId);
    case "active":
      if (sameIdentity(state.current, target) && state.current.digest === target?.digest) return { kind: "unchanged", state, code: "already_active" };
      return activating(target, state.current, operationId);
    case "activating":
      if (state.operationId === operationId && sameIdentity(state.target, target)) return { kind: "unchanged", state, code: "noop" };
      return { kind: "rejected", code: "switch_in_progress", message: "A SPACE activation is in progress." };
    case "failed":
      if (explicit) return activating(target, null, operationId);
      return activating(target, state.recovery, operationId);
  }
}

export function retryActivation(state: ActiveSpaceState, input: { target: SpaceRef | null; operationId: OperationId }): TransitionResult {
  if (state.status !== "activating" && state.status !== "failed") {
    return { kind: "rejected", code: "invalid_arguments", message: "No activation operation to retry." };
  }
  if (state.operationId !== input.operationId) return { kind: "rejected", code: "invalid_arguments", message: "Operation id mismatch." };
  if (!sameTarget(state.target, input.target)) return { kind: "rejected", code: "invalid_arguments", message: "Retry cannot change the target snapshot." };
  return { kind: "changed", state: { status: "activating", operationId: state.operationId, target: input.target, recovery: state.recovery, apply: "queued" } };
}

export function recoverPrevious(state: ActiveSpaceState): SpaceRef | null | "no_recovery_target" {
  if (state.status === "failed") return state.recovery;
  if (state.status === "active" || state.status === "inactive") return state.previous;
  return "no_recovery_target";
}

export function statesEquivalent(a: ActiveSpaceState, b: ActiveSpaceState | null): boolean {
  const normalize = (state: ActiveSpaceState | null): ActiveSpaceState => state ?? { status: "inactive", previous: null };
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

export function filterCompletions(entries: readonly CompletionEntry[], prefix: string, active: SpaceRef | null): CompletionEntry[] | null {
  const ordered = [...entries].sort((a, b) => a.value < b.value ? -1 : a.value > b.value ? 1 : 0);
  const items = [...reservedCompletions(), ...ordered].map(item => ({
    ...item,
    label: active && item.value === active.id ? `${item.label} (active)` : item.label,
  })).filter(item => item.value.startsWith(prefix));
  return items.length ? items : null;
}
