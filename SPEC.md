# Step Code Spaces specification

Status is proposed. The target host is Step Code 0.3.1. This revision makes the workspace directory the owner of each SPACE catalog.

## Summary

A SPACE is a named workspace profile owned by one canonical workspace directory. Each SPACE has its own `AGENTS.md` and skills. Activating a SPACE changes the current session's instructions and skill contributions. It does not change global Step Code settings, another workspace's catalog, or other sessions.

V1 delivers the create and activate loop for `AGENTS.md` and skills, workspace-local storage, a workspace default pointer, startup activation, command argument suggestions, and limited hot reload. It ships as the native Step package `stepcode-spaces` version `0.1.0`. Prompt templates, plugins, and MCP servers remain deferred.

## Goals

- Let users create, activate, switch, inspect, retry, and deactivate SPACEs.
- Restore the active SPACE when a session resumes or reloads.
- Keep active SPACE state per session.
- Verify the expected `AGENTS.md` snapshot and loaded skills.
- Let two workspace directories use the same SPACE ids without collision.
- Activate a workspace's default SPACE when a new session starts in that workspace.
- Load project-local SPACE resources only while Step Code project trust is active.

## Non-goals

- No global SPACE catalog or global active SPACE.
- No rewrite of `~/.stepcode/config.toml` or settings files in v1.
- No cross-workspace SPACE references or fallback to another directory's catalog.
- No automatic capture of the current session's instructions or skills during creation.
- No `/space update` or `/space delete` commands in v1.
- No prompt-template switching in v1.
- No plugin enable or disable switching in v1.
- No MCP server profile switching in v1.
- No sandbox, secret store, history rewrite, or exclusive skill replacement.

## User stories

- As a user, I can create a SPACE with its own `AGENTS.md` and skills in the current workspace.
- As a user, I can activate a SPACE and verify its instructions and skills.
- As a user, I can switch to another SPACE or return to the previous one.
- As a user, I can deactivate the current SPACE and later restore it.
- As a user, I can set or clear the default SPACE for this workspace.
- As a user, I can start a new session in a workspace and get that workspace's default SPACE.
- As a user, I can use the same SPACE id in two workspaces without either workspace changing the other.
- As an agent, I can call `create_profile` with explicit SPACE content.

## Host contract

The extension uses confirmed Step Code 0.3.1 APIs.

- `pi.registerCommand()` registers commands. Its `getArgumentCompletions(prefix)` callback supplies argument suggestions.
- `pi.registerTool()` registers agent tools.
- `resources_discover` contributes SPACE skill paths. `session_start` restores state and runs before startup resource discovery.
- `before_agent_start` injects the SPACE `AGENTS.md` block for one turn.
- `pi.appendEntry()` stores session state outside model context.
- `ctx.reload()` reloads resources. `pi.sendUserMessage()` queues the internal apply command.
- `event.systemPromptOptions.skills` exposes loaded skill metadata for verification.
- `ctx.isProjectTrusted()` reports whether project-local trust is active, including temporary decisions and CLI overrides.
- `ctx.getSystemPromptOptions()` exposes the same loaded metadata inside command handlers, so `/space status` can finish post-reload verification without waiting for a prompt.
- `before_agent_start` caches loaded skill metadata for the current turn so the `space_status` tool can verify without command-only APIs.
- `CONFIG_DIR_NAME` supplies the host config directory name.
- `withFileMutationQueue()` serializes agent-driven filesystem mutations.
- Project-local `.stepcode` resources load only after trust.

Tools cannot call `ctx.reload()` directly. Tool-triggered activation uses the same queued command path as slash commands.

Step Code logs extension errors and continues the agent turn. Throwing from `before_agent_start` does not block a provider request. V1 reports verification failure without claiming that it blocked the turn.

V1 installs the extension at user or global scope. A project-local extension is not sufficient because project extensions load only after trust, while this extension must enforce trust before reading a workspace SPACE catalog. The supported trust-grant path is `/trust` followed by a Step Code restart, or a one-run override such as `--approve`. A reload alone does not grant trust.

## Package contract

The repository root is the package root. `package.json` declares `stepcode-spaces` version `0.1.0`, the `pi-package` keyword, and `pi.extensions` pointing at the TypeScript entry point. Core host packages are peer dependencies and are not bundled. Step Code loads the TypeScript through `jiti`, so V1 has no build output.

The Step Code host package is supplied by the runtime and is not available from the public npm registry in this environment. Local typechecking uses ambient declarations for the host surface. Runtime imports resolve through Step Code's package loader.

The supported development install is `step install /path/to/stepcode-spaces` at user scope. A one-run smoke test uses `step --no-extensions -e ./extensions/index.ts`. V1 does not use `step.plugin.json`, because the declarative plugin format cannot execute the required extension.

## Workspace root resolution

The workspace root is the canonical absolute path produced by resolving `ctx.cwd` with `realpath` at `session_start`.

- The extension resolves and pins this path before reading any project-local SPACE file.
- The root is the current working directory itself. The extension does not search for a Git root, walk to a parent directory, or use a global fallback.
- A nested working directory is a distinct workspace. Two physical directories always have distinct catalogs.
- Symlink aliases that resolve to the same physical directory share one catalog.
- The canonical catalog root must remain beneath the canonical workspace root. A symlinked config directory, `spaces` directory, or catalog entry that escapes the workspace is rejected.
- If `ctx.cwd` cannot be resolved, the session uses the base setup, reads no project-local SPACE files, and reports `workspace_unresolved`.
- On reload, the extension resolves the root again. If it differs from the root recorded in restored session state, that state is invalid for the new workspace.

Every SPACE id is resolved only inside the pinned workspace root. The same id in another root is a different SPACE even when its display name and digest match.

### Ownership options and decision

| Option | Consistency and isolation | Migration and operation | Decision |
|---|---|---|---|
| Keep one global catalog and namespace ids by directory | Files remain globally owned, and every read still needs a directory key. Trust and default precedence stay ambiguous. | Low file movement, high contract complexity. | Rejected. |
| Use the nearest Git root or ancestor catalog | Non-Git workspaces need another rule, and nested directories can inherit unexpectedly. | Requires VCS discovery and fallback behavior. | Rejected. |
| Use canonical `ctx.cwd` as the catalog root | One directory maps to one catalog. Equal ids in different directories cannot collide. | Local files move only if a user chooses to copy them. | Selected. |

The extension is the sole writer of catalog files and the default pointer. Session entries are written only by the extension for their own session. The legacy global directory is not a second live source of truth.

## Data model

### SPACE definition

```json
{
  "schemaVersion": 1,
  "id": "frontend",
  "name": "Frontend",
  "description": "UI implementation and review",
  "agentsMd": "AGENTS.md",
  "skills": ["skills"]
}
```

`id` is the stable identifier within one workspace catalog. `name` is the display label. `agentsMd` is a relative path to the SPACE instruction file. `skills` is a list of relative directories that contain skills.

### Storage layout

```text
<workspaceRoot>/.stepcode/spaces/
  default.json
  frontend/
    space.json
    AGENTS.md
    skills/
      ui-review/SKILL.md
      accessibility/SKILL.md
```

Implementations use the host's `CONFIG_DIR_NAME` rather than hardcoding `.stepcode`; `.stepcode` is the Step Code distribution's directory name.

The catalog root is `<workspaceRoot>/<CONFIG_DIR_NAME>/spaces/`. A SPACE root is `<catalogRoot>/<id>/`. Creation staging directories use a distinct temporary name and are ignored by catalog scans.

### Workspace default pointer

`default.json` has this shape:

```json
{
  "schemaVersion": 1,
  "defaultSpaceId": "frontend"
}
```

- An absent pointer means the workspace has no default SPACE.
- `defaultSpaceId` is an id in the same workspace catalog. The pointer cannot contain a path or a reference to another workspace.
- The pointer stores no digest. A new session loads the current default snapshot and pins that digest in session state.
- Pointer writes validate the target SPACE, write a temporary file in the catalog root, and atomically rename it over `default.json`.
- Clearing the default removes `default.json`. A failed pointer update leaves the previous pointer unchanged.
- `/space default <id>` sets the pointer without activating the SPACE in the current session. `/space default --clear` clears it. `/space default` reports it.
- Creation does not change an existing pointer. When the workspace has no pointer, the first successfully created SPACE becomes the default. Creation sets the pointer but does not activate the SPACE.

### Invariants

- `id` uses lowercase alphanumeric segments separated by single hyphens and is unique in the workspace catalog.
- Reserved command words cannot be SPACE ids: `create`, `default`, `status`, `retry`, `previous`, and `deactivate`.
- `schemaVersion` is `1`.
- All manifest paths are relative to the SPACE root and remain inside it after symlink resolution.
- `AGENTS.md` exists, is readable, is nonempty, and is at most 1 MiB.
- The skills list contains at least one path, and every declared path contains a valid `SKILL.md`.
- A SPACE contains at most 100 skills.
- Each skill directory is at most 10 MiB and contains only regular files and directories.
- Skill names are unique within the SPACE.
- The catalog stores no credentials.
- A SPACE snapshot digest covers `space.json`, `AGENTS.md`, and every file under the declared skill paths.

The digest is SHA-256 over `space.json` bytes, `AGENTS.md` bytes, and each skill file's relative path and bytes in sorted order.

### Session state

```ts
type SpaceRef = {
  workspaceRoot: string;
  id: string;
  digest: string;
};

type ActiveSpaceState =
  | { status: "inactive"; previous: SpaceRef | null }
  | {
      status: "activating";
      operationId: string;
      target: SpaceRef | null;
      recovery: SpaceRef | null;
      apply: "queued" | "applying";
    }
  | {
      status: "active";
      current: SpaceRef;
      previous: SpaceRef | null;
    }
  | {
      status: "failed";
      operationId: string;
      target: SpaceRef | null;
      recovery: SpaceRef | null;
      error: { code: string; message: string };
    };

type SpaceSessionEntry = {
  schemaVersion: 2;
  workspaceRoot: string;
  state: ActiveSpaceState;
};
```

A null `target` means the base setup without a SPACE. A null `recovery` means the base setup. The `recovery` field is the explicit rollback target. It never points to the failed target. An inactive state retains `previous` so `/space previous` can restore the last deactivated SPACE.

Every `SpaceRef.workspaceRoot` must equal the enclosing `SpaceSessionEntry.workspaceRoot`. The extension never creates a `previous`, `recovery`, `current`, or `target` reference to another workspace. SPACE identity is `(workspaceRoot, id)`, not the id alone. The digest pins the content snapshot version and is not part of identity.

The session state is stored as a custom entry with `customType: "stepcode.spaces"` through `pi.appendEntry()`. Custom entries do not enter model context. Restoration reads the current session branch and selects the newest SPACE entry first. A schema-1 entry is recognized as legacy, ignored with `legacy_space_state_ignored`, and replaced by current-workspace startup rules. A valid schema-2 entry has a matching workspace root, valid reference roots, a known state variant, valid ids and digests, a nonempty operation id where required, and consistent target and recovery invariants. A newest same-workspace entry with schema version greater than 2 or a malformed schema-2 shape fails closed and does not fall back to an older entry or the default pointer. History is never rewritten.

## Creation

### Command

```text
/space create <id> --agents <path> [--skills <path> ...] [--name <label>] [--description <text>]
```

Without flags, `/space create <id>` opens an interactive flow. It collects the display name and description, opens an `AGENTS.md` editor, and shows a picker over currently discovered skills. The selected skill files are copied into the SPACE.

Creation performs these steps.

1. Require active project trust and resolve the current workspace root.
2. Validate the id and input paths.
3. Create a staging directory under the workspace's SPACE catalog.
4. Copy `AGENTS.md` and skills into the staging directory.
5. Validate skill frontmatter, names, path containment, sizes, and duplicate names.
6. Write `space.json` last.
7. Atomically rename the staging directory to its final id.
8. If the workspace has no default pointer, atomically write `default.json` for the new id. A pointer write failure leaves the SPACE created but reports that the default was not set.

Creating an existing id in the same workspace fails without changing the existing SPACE. The same id in another workspace is independent and may be created normally. A failed creation removes only its staging directory.

### Agent tools

```json
{
  "name": "create_profile",
  "input": {
    "id": "frontend",
    "name": "Frontend",
    "description": "UI implementation and review",
    "agentsMd": "# Frontend space\n\nUse the UI review workflow.",
    "skills": [
      { "name": "ui-review", "description": "Review UI changes", "instructions": "Check accessibility, states, and visual parity." }
    ],
    "activate": false
  }
}
```

`create_profile` writes the same workspace-local catalog layout as `/space create`. It requires active project trust and host UI confirmation before any write. The confirmation shows the workspace root, SPACE id, `AGENTS.md` preview, skill names, and source paths. Non-interactive calls fail closed. When `activate` is true, the tool requests activation after creation and reports `queued` until reload and verification complete.

`activate_space` accepts an existing SPACE id in the current workspace. It requires active project trust and the same detailed host UI confirmation before queuing activation. Non-interactive calls fail closed. It uses the same queued activation path as `/space <id>`.

`space_status` is an agent-callable verification tool. It combines skill metadata cached by the current turn's `before_agent_start` with fresh on-disk snapshot validation, appends the resulting verified or failed state, and returns the current id, target id, digest, loaded SPACE skill names, and stable error code. With no current-turn cache it returns `unverified` and asks for `/space status` or a new prompt. Step 5 uses it after a queued activation in a later turn. A tool result never claims that a queued activation is already verified.

## Commands

```text
/space
/space <id>
/space create <id> [flags]
/space default [<id> | --clear]
/space status
/space retry
/space previous
/space deactivate
```

`/space` without an id opens a selector for the current workspace. It does not change state until the user chooses. Reserved words are `create`, `default`, `status`, `retry`, `previous`, and `deactivate`.

`/space status` reports the workspace root, trust state, session state, current id, target id, digest, operation id, recovery target, default id when readable, completion diagnostics, and loaded SPACE skill names. It does not print instruction or skill bodies.

## Argument completions

`/space` registers `getArgumentCompletions(prefix)` through `pi.registerCommand()`.

- The callback is synchronous and performs no filesystem I/O.
- It completes only the first argument. Flags and later arguments are not handled.
- At `session_start`, the extension builds a completion cache only after `ctx.isProjectTrusted()` returns true. The cache contains valid SPACE ids and display names from the current workspace catalog.
- The cache never contains `AGENTS.md` or skill bodies.
- The cache also contains the six reserved command words. These remain available when the project is untrusted because they do not expose project-local content.
- Successful creation and pointer changes refresh the catalog cache. Failed staging cleanup leaves it unchanged. A root change or reload creates a fresh cache.
- The cache stores only `id`, display name, and description. The synchronous callback derives the active marker from current in-memory session state, so every state transition is reflected without a cache refresh. Each item has `value` set to the id or reserved word. The active SPACE's label ends with ` (active)`.
- Results use a case-sensitive `value.startsWith(prefix)` filter. An empty prefix returns all entries. Reserved words appear first in the fixed order above, followed by SPACE ids in lexical order.
- If no item matches, the callback returns `null`.
- If the catalog cannot be read, the callback discards all cached SPACE ids and returns reserved words only. It records the stable diagnostic `completion_catalog_unavailable` for `/space status` and never falls back to the global catalog or another workspace. A successful catalog scan clears the diagnostic.

Examples:

- `/space fro` suggests `frontend` when the current workspace contains that valid SPACE.
- `/space cr` suggests `create`.
- An untrusted workspace suggests reserved words but no project-local SPACE ids.

## Startup and restoration

`session_start` runs before startup `resources_discover`. The extension uses that order to make activation deterministic.

### Startup sequence

1. Resolve and pin the canonical workspace root from `ctx.cwd`. If resolution fails, use the base setup, skip all project-local reads, and notify `workspace_unresolved`.
2. Evaluate `ctx.isProjectTrusted()`. Build the completion cache only when trust is active.
3. Read the current session branch and select the newest `stepcode.spaces` entry. If it is schema 1, notify `legacy_space_state_ignored` and apply current-workspace startup rules. If its envelope names another workspace root, ignore the SPACE history for this workspace and apply current-workspace startup rules without falling back to an older entry. If it names the current root, validate its full schema-2 shape, references, ids, digests, operation id, and state invariants. A newest same-workspace entry with schema version greater than 2 or a malformed schema-2 shape fails closed and does not fall back to an older entry or the default pointer.
4. If a valid entry exists, restore it and do not apply the workspace default. Restoration follows the state-specific rules below.
5. If no valid entry exists and the project is untrusted, remain inactive in memory, append no SPACE state, notify `project_untrusted`, and read neither the pointer nor the catalog. After trust is granted through `/trust` plus a restart, or through a one-run override such as `--approve`, a new session can perform first-session default activation.
6. If no valid entry exists and the project is trusted, read and validate `default.json`.
   - An absent pointer appends `inactive` with `previous: null`.
   - An invalid pointer appends `inactive` with `previous: null` and notifies `invalid_default`.
   - A missing or invalid target appends `inactive` with `previous: null` and notifies `default_unavailable`.
7. If the default target is valid, load and validate its complete snapshot before changing state. Append `activating` with a new operation id, the target reference, `recovery: null`, and `apply: "applying"`.
8. Startup `resources_discover` validates the pinned snapshot again and contributes the default SPACE's skill paths during the same startup. No command is queued from `session_start`, so activation cannot race initial resource discovery.
9. The next `before_agent_start` or `/space status` verifies the loaded snapshot and skill metadata, then appends `active` or `failed`.

A new trusted session with no valid SPACE state activates the workspace default. A resumed or reloaded session restores its own state instead. This prevents a reload during activation from starting a second operation.

### Restored state rules

- `inactive` contributes no SPACE resources. It does not auto-activate the default.
- `active` contributes its skills when trust is active and re-verifies its pinned snapshot on the next `before_agent_start`.
- `activating` with `apply: "queued"` restored during startup means the apply operation never started. Restore `recovery` as active when it is non-null, otherwise restore `inactive`, notify `activation_interrupted`, and contribute the recovered SPACE skills during startup discovery. The abandoned target is not activated.
- `activating` with `apply: "applying"` contributes the target's skills when trust is active, then verifies on the next `before_agent_start` or `/space status`.
- `failed` contributes no SPACE skills and injects no SPACE instructions. The user chooses `/space retry`, `/space previous`, or `/space deactivate`.
- Restoring `activating` or `failed` never starts a timer or blindly reloads the extension.

If restored state targets a SPACE but project trust is inactive, the extension appends or preserves `failed` with error code `project_untrusted`, contributes no project-local SPACE resources, and injects no SPACE block. For an active state, the extension creates a new operation id, sets the failed target to the former current SPACE, and sets recovery to its previous reference. For an activating state, the existing target, recovery, and operation id are retained.

### Post-reload verification

`applying` means the apply operation has started. Resource discovery or reload may still be in progress or may already be complete. The state is not yet verified. `/space status` uses `ctx.getSystemPromptOptions()` to inspect loaded skills. `space_status` uses the current turn's cached skill metadata. Both use fresh disk validation. If discovery or reload did not complete, verification appends `failed` with `reload_failed` or `discovery_failed`, and `/space retry` can start one new apply operation.

- Success appends `active`, or `inactive` for a null target, and refreshes status and autocomplete labels.
- Failure appends `failed`, injects no SPACE `AGENTS.md`, and reports the stable error.
- While `apply` is `queued` in a live runtime, the recovery SPACE remains the effective setup until reload. A prompt receives the recovery SPACE's existing skills and `AGENTS.md`, or the base setup when recovery is null. It never receives the target SPACE's skills or instructions before apply.
- A prompt that arrives while `apply` is `applying` runs verification before injection.

## Activation

### Sequence

1. Require active project trust only for a non-null target. Resolve the requested id only in the pinned workspace catalog and validate the target SPACE snapshot. For a null target, validate the base setup instead without requiring trust.
2. If the same workspace root, id, and digest are already active, report `already_active` without reloading.
3. Append an `activating` entry with the target reference, recovery target, operation id, and `apply` set to `queued`.
4. Queue an internal `/space-apply <operationId>` command with `pi.sendUserMessage(command, { deliverAs: "followUp", expandPromptTemplates: true })`.
5. The internal command validates the operation id and current state.
6. The internal command sets `apply` to `applying`, calls `ctx.reload()`, and returns.
7. The new extension instance restores `activating` and contributes the target SPACE's skills through `resources_discover` only when project trust is active. It contributes no SPACE skills for a null target.
8. The next `before_agent_start` or `/space status` verifies the result. Null-target verification requires no SPACE skill paths, no SPACE instruction block, and a healthy base resource catalog. SPACE verification requires the pinned workspace root, snapshot digest, expected skill names and descriptions, and skill paths when the host exposes them.
9. If a null target verifies, append `inactive` with the recovery target as previous. Otherwise append `active` with the target as current and the recovery target as previous. Inject the SPACE's `AGENTS.md` block for that turn when a target exists.
10. If verification fails, append `failed`, inject no SPACE `AGENTS.md`, notify the user, and wait for an explicit recovery command. If failed-target skill descriptions already entered the failing turn's system prompt, `/space status` reports that residual state and the recovery reload removes those paths.

The internal apply command is not a public workflow. It exists because tools cannot reload the host directly.

### Retry and recovery

`/space retry` is valid only for `activating` or `failed` state. It reuses the persisted operation id. It never creates a second activation operation.

For `activating` with `apply` set to `queued`, retry queues the same internal command. For `activating` with `apply` set to `applying`, retry marks the operation queued and queues the internal command again. For `failed`, retry transitions to `activating` with the same target, recovery target, and operation id. A SPACE target also requires active project trust.

`/space previous` uses the active or inactive state's `previous` reference. From `failed`, it uses the explicit `recovery` reference. If the selected reference is null, is for another workspace, or cannot be loaded, it reports `no_recovery_target` or the stable validation error and changes no state. A rollback from `failed` creates a new operation whose recovery target is null. A crash during that rollback cannot restore the failed SPACE.

`/space deactivate` activates the base setup and does not require project trust. From `failed`, it preserves the explicit recovery target. It never treats the failed target as the recovery target.

### State transitions

| Current | Event | Next | Notes |
|---|---|---|---|
| `inactive` | Valid activation request | `activating` | Persist target and queue apply. |
| `inactive` | Deactivate | `inactive` | No-op. |
| `active` | Same root, id, and digest | `active` | No reload. |
| `active` | Different valid target | `activating` | Current becomes previous and recovery. |
| `active` | Previous | `activating` | Target previous and retain current as recovery. |
| `active` | Snapshot verification fails | `failed` | New operation id, former current target, previous recovery. |
| `active` | Project trust lost for SPACE target | `failed` | Record `project_untrusted` and contribute no local resources. |
| `activating` | Same operation id | `activating` | Retry reuses the operation. |
| `activating` | Different target, previous, or deactivate | `activating` | Reject with `switch_in_progress`. No state change. |
| `activating` | Project trust lost for SPACE target | `failed` | Record `project_untrusted` and contribute no local resources. |
| `activating` | SPACE inputs verify | `active` | Inject `AGENTS.md` for this turn. |
| `activating` | Base target verifies | `inactive` | Remove SPACE resources and instructions. |
| `inactive` | Previous | `activating` | Target the retained previous SPACE. |
| `activating` | Inputs fail | `failed` | Inject no SPACE instructions. |
| `failed` | Retry | `activating` | Reuse target, recovery, and operation id. |
| `failed` | Explicit `/space <id>` | `activating` | Start a new operation with `recovery: null`. |
| `failed` | Previous | `activating` | Target the recovery SPACE with null recovery. |
| `active` | Deactivate | `activating` | Target base and retain current as recovery. |
| `failed` | Deactivate | `activating` | Target base and retain explicit recovery. |

## AGENTS.md behavior

- The active SPACE's `AGENTS.md` is appended as a delimited block to the system prompt in `before_agent_start`.
- The extension does not inject a persistent chat message.
- The block comes from the active snapshot on every turn.
- Each turn rechecks project trust, workspace root, and file validity before injection.
- A valid `AGENTS.md` content edit hot reloads on the next turn. The extension recomputes the snapshot digest, appends an updated active reference, and injects the new bytes.
- A missing or invalid `AGENTS.md` fails closed and injects no SPACE block.
- A `space.json` or declared skill-path change requires `/space retry`. The extension does not hot reload structural changes.
- Switching SPACEs removes the old block from future system prompts.
- Existing global and project context files remain additive.
- Session history is never rewritten.
- A failed activation injects no SPACE `AGENTS.md` block.
- An untrusted project never receives a project-local SPACE block.

## Skills behavior

- `resources_discover` returns skill paths only when project trust is active and the restored reference belongs to the current workspace.
- Before returning paths, `resources_discover` revalidates the pinned snapshot digest, workspace containment, skill files, and expected skill names. It returns no paths for an invalid snapshot.
- Paths are returned for `active` state and for `activating` state with `apply` set to `applying`.
- The host loads skill descriptions into the system prompt and full `SKILL.md` files on demand.
- Reload removes the previous SPACE's paths from future discovery.
- Baseline global, project, package, and CLI skills remain additive.
- Creation rejects duplicate skill names inside a SPACE.
- Activation verifies each expected SPACE skill name and description.
- Activation verifies the skill path when the host exposes path metadata.
- A missing skill, changed description, or path mismatch fails activation.
- A valid skill content edit marks `reload_required`. The user runs `/space retry` or `/reload` to refresh the host skill catalog. The extension does not claim that edited skill metadata is loaded before reload.
- Previously read skill instructions remain in session history. V1 does not claim to erase them.
- SPACE skill paths always come from the current workspace's catalog. The extension never contributes paths from the legacy global SPACE catalog.

## Trust behavior

Project-local SPACE files are extension-managed project resources. The host does not auto-discover this catalog, so the extension must enforce the same trust boundary explicitly.

- `ctx.isProjectTrusted()` is checked at `session_start` and again in every command, tool, `resources_discover`, and `before_agent_start` path that reads or writes project-local SPACE data.
- Before trust, the extension does not stat, enumerate, read, copy, create, rename, or delete anything under the workspace's `.stepcode/spaces/` directory.
- An untrusted `/space` selector and completion cache contain no project-local SPACE ids.
- `/space <id>`, `/space create`, `/space default`, `/space default <id>`, `/space default --clear`, `activate_space`, and `create_profile` fail with `project_untrusted` when trust is inactive. They perform no pointer read, catalog read, or write.
- `/space status` may report the base session state and trust state without reading the catalog.
- `/space deactivate` may return to the base setup without trust.
- `/space retry` and `/space previous` reject SPACE targets while untrusted. They do not queue a reload that could load local skills.
- If trust is lost on reload, active or applying SPACE state becomes `failed` with `project_untrusted`; no local skill paths or instructions are contributed.
- Project trust is an input-loading guard, not a sandbox. SPACE content remains instruction content inside the user's existing trust boundary.

Path traversal, escaping symlinks, special files, oversized inputs, and duplicate skill names remain rejected at the catalog boundary. The extension never executes skills during creation. Logs and tool results contain ids, roots, paths, digests, and error codes, not instruction or skill bodies. Credentials are never stored in a SPACE.

## Failure behavior

| Failure | Required behavior |
|---|---|
| Workspace root cannot be resolved | Use base setup, read no local SPACE files, notify `workspace_unresolved`. |
| Project trust inactive | Read or write no local SPACE files. Return `project_untrusted` for SPACE-targeted operations. |
| Invalid manifest or id | Reject with a stable error code. Write nothing. |
| Existing id on create in the same workspace | Fail without changing the existing SPACE. |
| Same id exists in another workspace | Allow it. The roots and session references are independent. |
| Missing `AGENTS.md` or skills | Fail before session state changes. |
| Path traversal or escaping symlink | Reject at the catalog boundary. |
| Catalog root escapes the workspace through a symlinked config or `spaces` directory | Reject the catalog and use base setup. |
| Duplicate skill name | Reject creation. |
| Malformed default pointer | Use base setup, append inactive for a new trusted session, and notify `invalid_default`. |
| Default SPACE missing or invalid | Use base setup, append inactive for a new trusted session, and notify `default_unavailable`. |
| Queue failure after state append | Restore `recovery` as active, or `inactive` when recovery is null. Report `queue_failed`. No reload occurred. |
| Reload failure | Append or preserve `failed` with `reload_failed`. If the old runtime cannot write after teardown, restored `applying` state fails on `/space status`. Inject no SPACE `AGENTS.md`. Report any previously loaded skill metadata that remains until recovery reload. Support `/space retry`. |
| Post-reload verification failure | Append `failed`. Inject no SPACE `AGENTS.md`. Wait for explicit recovery. |
| Active SPACE deleted or changed | Fail visibly on the next verification. Require explicit selection. |
| `AGENTS.md` content changed | Recompute the snapshot digest, append the updated active reference, and inject the new bytes on the next turn. |
| Skill content changed | Mark `reload_required` and require `/space retry` or `/reload` before claiming the new skill metadata is loaded. |
| `space.json` or declared skill paths changed | Require `/space retry`. Do not hot reload structural changes. |
| Trust lost while SPACE state is active or applying | Append or preserve `failed` with `project_untrusted`; contribute no local resources. |
| Restored entry has another workspace root | Ignore it without rewriting history, then apply current-workspace startup rules. |
| Newest same-workspace entry is malformed schema 2 or uses schema greater than 2 | Fail closed. Do not fall back to an older entry or the default pointer. |
| Legacy schema-1 session entry | Ignore it without rewriting history, notify `legacy_space_state_ignored`, then apply current-workspace startup rules. |
| Completion catalog read failure | Discard cached ids, return reserved words only, and record `completion_catalog_unavailable` for `/space status`. Never expose stale ids from another root. |
| Default pointer write failure | Leave the previous pointer unchanged and report the stable error code. |
| Session schema version greater than 2 | Fail closed. Schema 1 uses the explicit legacy exception above. |
| Concurrent creation of the same id in one workspace | Atomic directory claim allows one winner. |
| Concurrent sessions | Each session keeps independent state and resources. |

## Tree navigation

`session_before_tree` resolves the SPACE state at `preparation.targetId` and compares its workspace root and resource contribution with the current state. If navigation would change the active, activating, failed, previous, or recovery SPACE state, V1 cancels with `tree_space_state_change` and tells the user to deactivate or start a new session. If the SPACE state is equivalent, navigation proceeds. `session_tree` recomputes state from the new branch and refreshes status and autocomplete labels. No tree path may leave skill paths or `AGENTS.md` from the abandoned branch active.

## Migration impact

This section replaces the current global-catalog proposal.

- The catalog moves from `~/.stepcode/agent/spaces/` to `<workspaceRoot>/.stepcode/spaces/`.
- The default pointer is new workspace-local state at `<workspaceRoot>/.stepcode/spaces/default.json`.
- `SpaceRef` gains `workspaceRoot`. Session entries move to schema version 2 and add an envelope root.
- All commands and agent tools resolve ids in the current workspace. No global catalog fallback remains.
- Project-local catalogs are no longer deferred. Prompt templates, plugins, and MCP servers remain deferred.
- The legacy global directory is left untouched and is never read or written by the revised extension.
- Because the existing specification is proposed and the repository has no implementation, no automatic data migration is required. If prototype global SPACEs already exist, the user may review and copy a SPACE directory into each desired workspace catalog, then run `/space default <id>` there. The source copy is not deleted.
- Existing schema-1 session entries are invalid under the new contract. The extension ignores them, preserves history, reports `legacy_space_state_ignored`, and applies startup rules for the current workspace.
- Rolling back to the old proposal leaves workspace-local files unused and the legacy global files unchanged. No migration step destroys either copy.

## Acceptance criteria

1. Create a SPACE with a unique `AGENTS.md` and two skills. Confirm the files exist under the current workspace's `.stepcode/spaces/<id>/` and the manifest validates.
2. Activate the SPACE and observe a real reload.
3. Confirm both skills appear in the loaded skill metadata.
4. Confirm the SPACE's `AGENTS.md` appears once in the system prompt.
5. Switch to a second SPACE. Confirm the first SPACE's paths and `AGENTS.md` block are absent from the next system prompt.
6. Resume the session and confirm the active SPACE is restored from its workspace-qualified reference.
7. Run two sessions with different SPACEs and confirm they do not affect each other.
8. Repeat activation with the same workspace root, id, and digest and confirm no second reload is queued.
9. Force a queue failure before reload and confirm the recovery SPACE is restored as active, or base setup is restored when recovery is null. Confirm no reload occurred and the failed target was not applied.
10. Fail post-reload verification and confirm no `AGENTS.md` block is injected.
11. Confirm `/space previous` targets the explicit recovery SPACE and never the failed SPACE.
12. Run `/space deactivate` and confirm base resources return.
13. Confirm settings files and existing session history remain unchanged.
14. Confirm `create_profile` uses the same validation and workspace storage path as `/space create`.
15. Confirm path traversal, escaping symlinks, duplicate skill names, and existing ids are rejected.
16. Confirm prompt templates, plugins, MCP servers, and global settings remain unchanged.
17. Deactivate a SPACE, run `/space previous`, and confirm the same snapshot is restored through reload and verification.
18. Type `/space fro` in a workspace containing `frontend` and confirm `getArgumentCompletions` suggests `frontend`. Type `/space cr` and confirm `create` is suggested.
19. Confirm an untrusted workspace suggests reserved command words but no project-local SPACE ids.
20. Set a workspace default, start a new trusted session in that workspace, and confirm startup contributes the default skills during initial resource discovery. Confirm `/space status` or the first agent turn verifies the snapshot and appends `active` without a startup reload.
21. Confirm an existing active session restores its own SPACE on reload instead of applying a changed default pointer.
22. Confirm a corrupt default pointer or a pointer to a missing SPACE leaves a new session on the base setup with a visible stable error. Confirm an absent pointer is a normal no-default state.
23. Force startup verification failure and confirm no `AGENTS.md` block is injected. Confirm `/space status` reports `failed` and `/space retry` reuses the same operation id.
24. Confirm a nested working directory uses its own catalog rather than a parent catalog.
25. Confirm two symlink aliases of one physical directory resolve to the same workspace root.
26. Confirm the legacy global catalog is neither read nor modified.
27. Confirm schema-1 session entries are ignored without rewriting the session and current-workspace startup rules then run.
28. In an untrusted workspace with a valid local default, confirm startup stays on base resources, exposes no local completion ids, injects no local instructions, and rejects SPACE-targeted commands. Confirm `/space default` and `/space default --clear` also fail without reading or writing the pointer. After `/trust` plus a restart, or a new session with `--approve`, confirm the local default activates.
29. Force a trusted completion catalog read failure. Confirm suggestions contain reserved words only, no stale SPACE ids remain, and `/space status` reports `completion_catalog_unavailable`. Confirm a successful rescan clears the diagnostic.
30. In an untrusted workspace, run `/space deactivate` from active SPACE state and confirm the null target reaches verified inactive state without `project_untrusted`.
31. Finish a manual activation with `/space status` before sending any prompt. Confirm `applying` becomes `active` and the active autocomplete marker appears.
32. Navigate `/tree` to a branch with different SPACE state. Confirm navigation is canceled with `tree_space_state_change` and the current resources remain unchanged.
33. Place a malformed or future-schema SPACE entry as the newest same-workspace entry. Confirm fail-closed behavior with no fallback to an older entry or default.
34. Symlink the config or `spaces` directory outside the workspace. Confirm the catalog is rejected and base setup remains active.
35. Confirm null-target verification checks that no SPACE skill paths or instruction block remain and that the base resource catalog is healthy.
36. Force a loaded-skill metadata mismatch. Confirm no `AGENTS.md` is injected, `/space status` reports any residual failed-target skill descriptions, and recovery reload removes them.
37. Switch active SPACEs and confirm the ` (active)` autocomplete label follows current in-memory state without rebuilding the catalog cache.
38. Call `space_status` from an agent turn after a queued activation. Confirm it uses current-turn cached skill metadata plus fresh disk validation and returns `active`, `failed`, or `unverified` without requiring another user prompt.
39. Create the first SPACE in a workspace with no default. Confirm `default.json` is written and the SPACE is not activated.
40. Run `/space create` without flags. Confirm the `AGENTS.md` editor and discovered-skill picker appear and selected files are copied.
41. Invoke `create_profile` and `activate_space` without UI. Confirm `confirmation_required` and no filesystem or session-state mutation.
42. Confirm agent confirmation displays the workspace root, SPACE id, `AGENTS.md` preview, skill names, and source paths before writing or queuing activation.
43. Edit only `AGENTS.md` in an active SPACE. Confirm the next turn injects the new bytes and the active digest updates without reload.
44. Edit a skill file in an active SPACE. Confirm `reload_required` appears and the new metadata is not claimed until `/space retry` or `/reload`.
45. Edit `space.json` or a declared skill path. Confirm the change is rejected for hot reload and requires `/space retry`.

### Same-named SPACEs in two directories

Use two physical workspace directories, `ws-a` and `ws-b`. Trust both projects.

1. In `ws-a`, create `frontend` with `AGENTS.md` containing `SPACE_A`, one skill named `a-skill`, and a digest `digest-a`. Set it as the `ws-a` default.
2. In `ws-b`, create `frontend` with `AGENTS.md` containing `SPACE_B`, one skill named `b-skill`, and a different digest `digest-b`. Set it as the `ws-b` default.
3. Start a new session in `ws-a`. Confirm the persisted reference pins `realpath(ws-a)`, id `frontend`, and `digest-a`, that `SPACE_A` is injected, and that `a-skill` is loaded.
4. Start a second session in `ws-b`. Confirm the persisted reference pins `realpath(ws-b)`, id `frontend`, and `digest-b`, that `SPACE_B` is injected, and that `b-skill` is loaded.
5. Confirm both sessions can remain active concurrently. Switching or deactivating `ws-a` must not change `ws-b` state, prompt, or skills.
6. Resume the `ws-a` session after using `ws-b`. Confirm it restores `digest-a`, not `digest-b`.
7. Run `/space fro` in each workspace. Each completion list may contain the local `frontend`, but the selected value resolves against that session's pinned root.
8. Confirm the two catalogs have distinct absolute paths and that creating, activating, or deleting content in one root never reads or writes the other root.
9. Retain a schema-2 `inactive` entry for `ws-a` in the current session branch, then resume that session with `ctx.cwd` set to `ws-b` and no valid `ws-b` entry. Confirm the `ws-a` inactive state and its `previous` reference are ignored, and the `ws-b` default activates through initial discovery and verification.

The check fails if either session reports the other workspace's digest, injects the other workspace's instructions, loads the other workspace's skills, stores a reference without the correct root, or lets an inactive entry from `ws-a` suppress the `ws-b` default.

## Design decisions

- **Foundational Thinking.** The spec defines workspace ownership, `SpaceRef`, and `ActiveSpaceState` before command behavior.
- **Package Shape.** V1 uses a native Step package with `pi.extensions`. A declarative plugin cannot execute the required command and event logic.
- **Boundary Discipline.** Manifest, path, size, skill, and trust validation happen at the catalog boundary. Activation uses validated values.
- **Make Operations Idempotent.** Atomic creation and digest-checked activation converge to the same state. Retry reuses the operation id.
- **Separate Before Serializing Shared State.** Active state belongs to one session. Catalog writes serialize only for the same workspace and SPACE id.
- **Laziness Protocol.** V1 includes only `AGENTS.md` and skills. Prompts, plugins, and MCP servers remain deferred.
- **Experience First.** `/space` provides a selector and argument suggestions. `/space status` reports the verified SPACE and loaded skills.
- **Hot Reload Boundary.** `AGENTS.md` content hot reloads because it is read per turn. Skill metadata changes require reload because the host discovers skills during resource loading.
- **Prove It Works.** Acceptance criteria exercise real reload, prompt, skill, resume, recovery, trust, startup, and cross-directory concurrency paths.

Stop conditions: none. The revision does not add a second live catalog, does not require a compatibility read from the legacy global catalog, and does not delete records owned by another workspace.

## Open decisions

- Should a later version replace baseline skills or remain an additive overlay? The confirmed host API is additive.
- Should a later version offer a clean-session mode for removing historical skill text from active context?
- What host API will support per-session plugin and MCP profiles with rollback?
- Should update and delete commands be added after the create and activate loop is proven?

## Verification strategy

V1 uses three test seams.

- Pure catalog and state tests cover ids, manifests, containment, symlinks, digests, atomic creation, default pointers, restoration, transitions, and completion filtering.
- Host-adapter tests use a mocked `ExtensionAPI` to cover registration, event wiring, trust gates, confirmation, queued reload, verification caches, and status output.
- A real Step Code smoke path loads the extension through `step --mode rpc`, exercises `/space`, creation, activation, reload, status, skills, trust, startup, and two independent workspaces.

## Host evidence

The target version is Step Code 0.3.1, confirmed with `step --version`. The evidence comes from the bundled documentation for that installation.

- Commands, argument completion, resource discovery, prompt injection, session entries, reload, trust, and error handling are in `/home/rnd332/.stepcode/bin/docs/extensions.md`.
- Skill discovery, collisions, validation, and history are in `/home/rnd332/.stepcode/bin/docs/skills.md`.
- Session branches and custom entries are in `/home/rnd332/.stepcode/bin/docs/session-format.md`.
- Project trust and permissions are in `/home/rnd332/.stepcode/bin/docs/security.md`.
