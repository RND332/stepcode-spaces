import type { ExtensionAPI } from "@step-harness/coding-agent";
import { CONFIG_DIR_NAME } from "@step-harness/coding-agent";
import { createHost } from "./host";
import { SpaceRuntime } from "./runtime";
import { activateSpaceToolDefinition, createProfileToolDefinition, spaceStatusToolDefinition } from "./tools";
import { SpaceError } from "./types";

export default function (pi: ExtensionAPI): void {
  const runtime = new SpaceRuntime(CONFIG_DIR_NAME);
  const guard = (error: unknown, ctx: { ui: { notify(message: string, level: "info" | "warning" | "error"): void } }) => {
    const code = error instanceof SpaceError ? error.code : "space_unavailable";
    ctx.ui.notify(error instanceof SpaceError ? `${error.code}: ${error.message}` : `${code}: ${error instanceof Error ? error.message : String(error)}`, "error");
  };
  pi.registerCommand("space", {
    description: "Manage workspace SPACEs",
    getArgumentCompletions: prefix => runtime.completions(prefix),
    handler: async (args, ctx) => { try { await runtime.handleSpaceCommand(args, createHost(pi, ctx, true)); } catch (error) { guard(error, ctx); } },
  });
  pi.registerCommand("space-apply", {
    description: "Internal SPACE apply operation",
    handler: async (args, ctx) => { try { await runtime.handleApplyCommand(args.trim(), createHost(pi, ctx, true)); } catch (error) { guard(error, ctx); } },
  });
  pi.registerTool(createProfileToolDefinition(runtime, pi));
  pi.registerTool(activateSpaceToolDefinition(runtime, pi));
  pi.registerTool(spaceStatusToolDefinition(runtime, pi));
  pi.on("session_start", async (event, ctx) => { try { await runtime.startSession(event, createHost(pi, ctx)); } catch (error) { guard(error, ctx); } });
  pi.on("resources_discover", async (event, ctx) => {
    try { return await runtime.discoverResources(event, createHost(pi, ctx)); } catch (error) { guard(error, ctx); return { skillPaths: [] }; }
  });
  pi.on("before_agent_start", async (event, ctx) => {
    try { return await runtime.beforeAgentStart(event, createHost(pi, ctx)); } catch (error) { guard(error, ctx); return { systemPrompt: event.systemPrompt }; }
  });
  pi.on("agent_settled", (_event, ctx) => { runtime.clearTurnCache(); void ctx; });
  pi.on("session_shutdown", async (event, ctx) => { try { await runtime.prepareShutdown(event, createHost(pi, ctx)); } catch (error) { guard(error, ctx); } });
  pi.on("session_before_tree", async (event, ctx) => {
    try { return await runtime.beforeTree(event, createHost(pi, ctx)); } catch (error) { guard(error, ctx); return { cancel: true }; }
  });
  pi.on("session_tree", async (event, ctx) => { try { await runtime.afterTree(event, createHost(pi, ctx)); } catch (error) { guard(error, ctx); } });
}
