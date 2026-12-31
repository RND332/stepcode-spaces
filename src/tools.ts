import { Type } from "typebox";
import type { SpacesHost } from "./host";
import { createHost } from "./host";
import type { SpaceRuntime } from "./runtime";
import type { ActivateSpaceInput, CreateProfileInput } from "./types";

function failure(error: unknown, runtime: SpaceRuntime) {
  return runtime.toolError(error);
}

export function createProfileToolDefinition(runtime: SpaceRuntime, pi: import("@step-harness/coding-agent").ExtensionAPI) {
  return {
    name: "create_profile", label: "Create SPACE", description: "Create a workspace SPACE after interactive confirmation.",
    parameters: Type.Object({
      id: Type.String(), name: Type.String(), description: Type.String(), agentsMd: Type.String(),
      skills: Type.Array(Type.Object({ name: Type.String(), description: Type.String(), instructions: Type.String() }), { minItems: 1, maxItems: 100 }),
      activate: Type.Optional(Type.Boolean()),
    }, { additionalProperties: false }),
    async execute(_id: string, input: Omit<CreateProfileInput, "activate"> & { activate?: boolean }, _signal: unknown, _update: unknown, ctx: import("@step-harness/coding-agent").ExtensionContext) {
      try { return await runtime.createProfileTool({ ...input, activate: input.activate ?? false }, createHost(pi, ctx)); }
      catch (error) { return failure(error, runtime); }
    },
  };
}

export function activateSpaceToolDefinition(runtime: SpaceRuntime, pi: import("@step-harness/coding-agent").ExtensionAPI) {
  return {
    name: "activate_space", label: "Activate SPACE", description: "Queue activation of a workspace SPACE after interactive confirmation.",
    parameters: Type.Object({ id: Type.String() }, { additionalProperties: false }),
    async execute(_id: string, input: ActivateSpaceInput, _signal: unknown, _update: unknown, ctx: import("@step-harness/coding-agent").ExtensionContext) {
      try { return await runtime.activateSpaceTool(input, createHost(pi, ctx)); }
      catch (error) { return failure(error, runtime); }
    },
  };
}

export function spaceStatusToolDefinition(runtime: SpaceRuntime, pi: import("@step-harness/coding-agent").ExtensionAPI) {
  return {
    name: "space_status", label: "SPACE status", description: "Verify SPACE state using current-turn loaded skill metadata and fresh disk validation.",
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_id: string, _input: unknown, _signal: unknown, _update: unknown, ctx: import("@step-harness/coding-agent").ExtensionContext) {
      try { return await runtime.spaceStatusTool(createHost(pi, ctx)); }
      catch (error) { return failure(error, runtime); }
    },
  };
}
