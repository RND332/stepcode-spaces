export type WorkspaceRoot = string & { readonly __brand: "WorkspaceRoot" };
export type SessionStartEvent = { reason: "startup" | "reload" | "new" | "resume" | "fork" };
export type ResourcesDiscoverEvent = { reason: "startup" | "reload"; cwd: string };
export type BeforeAgentStartEvent = { systemPrompt: string; systemPromptOptions?: PromptOptionsView };
export type SpaceId = string & { readonly __brand: "SpaceId" };
export type Digest = string & { readonly __brand: "Sha256" };
export type OperationId = string & { readonly __brand: "OperationId" };

export const RESERVED_WORDS = ["create", "default", "status", "retry", "previous", "deactivate"] as const;
export const CUSTOM_TYPE = "stepcode.spaces";

export type SpaceErrorCode =
  | "workspace_unresolved" | "project_untrusted" | "invalid_arguments" | "interactive_ui_required"
  | "invalid_space_id" | "space_exists" | "invalid_manifest" | "invalid_agents_md"
  | "invalid_skill" | "duplicate_skill_name" | "skill_limit_exceeded" | "skill_too_large"
  | "path_escape" | "special_file" | "snapshot_mismatch" | "space_unavailable"
  | "invalid_default" | "default_unavailable" | "pointer_write_failed" | "default_write_failed"
  | "completion_catalog_unavailable" | "legacy_space_state_ignored" | "invalid_space_state"
  | "activation_interrupted" | "queue_failed" | "reload_failed" | "discovery_failed"
  | "skill_metadata_mismatch" | "unexpected_space_skill" | "base_resources_unhealthy"
  | "verification_cache_unavailable" | "confirmation_required" | "confirmation_declined"
  | "switch_in_progress" | "no_recovery_target" | "already_active" | "tree_space_state_change"
  | "confirmation_stale" | "reload_required" | "creation_in_progress";

export class SpaceError extends Error {
  constructor(public readonly code: SpaceErrorCode, message: string) {
    super(message);
    this.name = "SpaceError";
  }
}

export type SpaceManifest = {
  schemaVersion: 1; id: SpaceId; name: string; description: string; agentsMd: string; skills: readonly string[];
};
export type DefaultPointer = { schemaVersion: 1; defaultSpaceId: SpaceId };
export type SpaceRef = { workspaceRoot: WorkspaceRoot; id: SpaceId; digest: Digest };
export type ActiveSpaceState =
  | { status: "inactive"; previous: SpaceRef | null }
  | { status: "activating"; operationId: OperationId; target: SpaceRef | null; recovery: SpaceRef | null; apply: "queued" | "applying" }
  | { status: "active"; current: SpaceRef; previous: SpaceRef | null }
  | { status: "failed"; operationId: OperationId; target: SpaceRef | null; recovery: SpaceRef | null; error: { code: SpaceErrorCode; message: string } };
export type SpaceSessionEntry = { schemaVersion: 2; workspaceRoot: WorkspaceRoot; state: ActiveSpaceState };
export type ExpectedSkill = { name: string; description: string; skillFilePath: string; baseDir: string };
export type HostSkillView = { name: string; description: string; filePath?: string; baseDir?: string };
export type PromptOptionsView = { skills?: readonly HostSkillView[] };
export type TurnVerificationCache = { stateKey: string; digest: Digest | null; promptOptions: PromptOptionsView; promptHasSpaceBlock: boolean; verification: "verified" | "observed" };
export type Snapshot = {
  ref: SpaceRef; manifest: SpaceManifest; agentsMdBytes: Buffer; agentsMdText: string;
  manifestBytes: Buffer;
  skillPaths: readonly string[]; skills: readonly ExpectedSkill[]; digest: Digest;
  skillFiles: readonly { relativePath: string; bytes: Buffer }[];
};
export type CompletionEntry = { value: string; label: string; description?: string };
export type CatalogScan = { entries: readonly CompletionEntry[]; diagnostic: "completion_catalog_unavailable" | null };
export type DefaultReadResult =
  | { kind: "absent" } | { kind: "invalid"; code: "invalid_default" }
  | { kind: "unavailable"; pointer: DefaultPointer; code: "default_unavailable" }
  | { kind: "valid"; pointer: DefaultPointer; target: Snapshot };
export type CreateSpaceInput = { id: SpaceId; name: string; description: string; agentsMd: Buffer; skillSources: readonly string[] };
export type CreateProfileInput = {
  id: SpaceId; name: string; description: string; agentsMd: string;
  skills: readonly { name: string; description: string; instructions: string }[]; activate: boolean;
};
export type ActivateSpaceInput = { id: SpaceId };
export type CreateSpaceResult = { snapshot: Snapshot; defaultInstalled: boolean; defaultError?: "default_write_failed" };
export type DecodeResult =
  | { kind: "none" } | { kind: "legacy" } | { kind: "foreign_workspace" }
  | { kind: "restored"; state: ActiveSpaceState } | { kind: "fail_closed"; code: "invalid_space_state" };
export type VerificationResult =
  | { verified: true; snapshot: Snapshot | null; loadedSpaceSkills: readonly ExpectedSkill[]; residualSpaceSkills: readonly HostSkillView[] }
  | { verified: false; code: SpaceErrorCode; message: string; residualSpaceSkills: readonly HostSkillView[] };
export type TransitionResult =
  | { kind: "changed"; state: ActiveSpaceState }
  | { kind: "unchanged"; state: ActiveSpaceState; code: "already_active" | "noop" }
  | { kind: "rejected"; code: SpaceErrorCode; message: string };
export type ToolResult = {
  content: readonly { type: "text"; text: string }[]; isError?: boolean;
  details: {
    state: ActiveSpaceState["status"]; verification?: "verified" | "unverified";
    currentId: SpaceId | null; targetId: SpaceId | null; digest: Digest | null; operationId: OperationId | null;
    recoveryId: SpaceId | null; loadedSpaceSkills: readonly string[]; residualSpaceSkills: readonly string[];
    disk?: "valid" | "invalid" | "not_checked"; code?: SpaceErrorCode;
  };
};

export function asWorkspaceRoot(value: string): WorkspaceRoot { return value as WorkspaceRoot; }
export function asSpaceId(value: string): SpaceId { return value as SpaceId; }
export function asDigest(value: string): Digest { return value as Digest; }
export function asOperationId(value: string): OperationId { return value as OperationId; }

export function reservedCompletions(): CompletionEntry[] {
  return RESERVED_WORDS.map(value => ({ value, label: value }));
}
