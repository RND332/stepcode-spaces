import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@step-harness/coding-agent", () => ({
  CONFIG_DIR_NAME: ".stepcode",
  withFileMutationQueue: async (_path: string, work: () => Promise<unknown>) => work(),
}));

import extension from "../src/index";

let root: string | undefined;
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = undefined; });

function setup() {
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const events = new Map<string, (event: any, ctx: any) => any>();
  const pi = {
    registerCommand: (name: string, definition: unknown) => commands.set(name, definition),
    registerTool: (definition: any) => tools.set(definition.name, definition),
    on: (name: string, handler: (event: any, ctx: any) => any) => events.set(name, handler),
    appendEntry: vi.fn(), sendUserMessage: vi.fn(),
  };
  extension(pi as never);
  return { pi, commands, tools, events };
}

async function context() {
  root = await mkdtemp(join(tmpdir(), "spaces-index-"));
  const branch: unknown[] = [];
  const ctx = {
    cwd: root, mode: "rpc", hasUI: true,
    ui: { notify: vi.fn(), select: vi.fn(async () => undefined), input: vi.fn(), editor: vi.fn(), confirm: vi.fn(async () => true) },
    sessionManager: { getBranch: () => branch },
    isProjectTrusted: () => true, getSystemPrompt: () => "base",
    reload: vi.fn(async () => {}), getSystemPromptOptions: vi.fn(() => ({ skills: [] })),
  };
  return { ctx, branch };
}

describe("extension registration", () => {
  it("registers commands, tools, and lifecycle events", () => {
    const { commands, tools, events } = setup();
    expect([...commands.keys()]).toEqual(["space", "space-apply"]);
    expect([...tools.keys()]).toEqual(["create_profile", "activate_space", "space_status"]);
    expect([...events.keys()]).toEqual(["session_start", "resources_discover", "before_agent_start", "agent_settled", "session_shutdown", "session_before_tree", "session_tree"]);
    expect(commands.get("space")?.getArgumentCompletions("cr")?.map((item: any) => item.value)).toEqual(["create"]);
  });

  it("keeps command-only APIs out of tools and queues the documented apply command", async () => {
    const { pi, commands, tools, events } = setup();
    const { ctx, branch } = await context();
    await events.get("session_start")!({ reason: "startup" }, ctx);
    await commands.get("space")!.handler("status", ctx);
    expect(ctx.getSystemPromptOptions).toHaveBeenCalledTimes(1);
    const promptReads = vi.mocked(ctx.getSystemPromptOptions).mock.calls.length;
    const created = await tools.get("create_profile")!.execute("call-1", {
      id: "tool", name: "Tool", description: "", agentsMd: "# Tool",
      skills: [{ name: "alpha", description: "Alpha", instructions: "Body" }], activate: false,
    }, undefined, undefined, ctx);
    expect(created.details.state).toBe("inactive");
    expect(ctx.getSystemPromptOptions).toHaveBeenCalledTimes(promptReads);
    expect(ctx.reload).not.toHaveBeenCalled();
    const activated = await tools.get("activate_space")!.execute("call-2", { id: "tool" }, undefined, undefined, ctx);
    expect(activated.details.state).toBe("activating");
    expect(pi.sendUserMessage).toHaveBeenCalledWith(`/space-apply ${activated.details.operationId}`, { deliverAs: "followUp", expandPromptTemplates: true });
    expect(ctx.reload).not.toHaveBeenCalled();
    expect(branch).toEqual([]);
  });

  it("reports the real session state when a tool fails before mutation", async () => {
    const { tools, events } = setup();
    const { ctx } = await context();
    await events.get("session_start")!({ reason: "startup" }, ctx);
    ctx.hasUI = false;
    const created = await tools.get("create_profile")!.execute("call-1", {
      id: "tool", name: "Tool", description: "", agentsMd: "# Tool",
      skills: [{ name: "alpha", description: "Alpha", instructions: "Body" }], activate: false,
    }, undefined, undefined, ctx);
    expect(created.details).toMatchObject({ state: "inactive", code: "confirmation_required" });
    expect(created.isError).toBe(true);
    const activated = await tools.get("activate_space")!.execute("call-2", { id: "tool" }, undefined, undefined, ctx);
    expect(activated.details).toMatchObject({ state: "inactive", code: "confirmation_required" });
    expect(activated.isError).toBe(true);
  });
});
