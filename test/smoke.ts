import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { loadSnapshot } from "../src/catalog";
import { asSpaceId, asWorkspaceRoot } from "../src/types";

type Frame = Record<string, any>;
const step = process.env.STEP_BIN ?? "step";
class Rpc {
  private next = 0;
  private pending = new Map<string, (frame: Frame) => void>();
  private lines: Frame[] = [];
  private stderr = "";
  readonly child;
  constructor(home: string, cwd: string, approve = true, probe?: string) {
    this.child = spawn(step, ["--mode", "rpc", "--no-extensions", "-e", resolve("src/index.ts"), ...(probe ? ["-e", probe] : []), ...(approve ? ["--approve"] : ["--no-approve"]), "--no-session", "--no-update-check", "--no-tools"], {
      cwd, env: { ...process.env, HOME: home, SMOKE_READY_FILE: join(home, "ready.txt"), SMOKE_PROMPT_FILE: join(home, "prompt.txt"), SMOKE_PAYLOAD_FILE: join(home, "payload.json"), SMOKE_EVENTS_FILE: join(home, "events.txt"), STEPCODE_SUBAGENT_CHILD: "", STEPCODE_DISABLE_PI_SERVICES: "1" }, stdio: ["pipe", "pipe", "pipe"],
    });
    createInterface({ input: this.child.stdout }).on("line", line => {
      const frame: Frame = JSON.parse(line); this.lines.push(frame);
      const resolvePending = this.pending.get(frame.id); if (resolvePending) { this.pending.delete(frame.id); resolvePending(frame); }
    });
    this.child.stderr.on("data", data => { this.stderr += String(data); });
  }
  send(frame: Frame): void { this.child.stdin.write(JSON.stringify(frame) + "\n"); }
  request(type: string, extra: Frame = {}): Promise<Frame> {
    const id = `smoke-${++this.next}`;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${type}\n${this.stderr}\n${JSON.stringify(this.lines.slice(-5))}`)), 60000);
      this.pending.set(id, frame => { clearTimeout(timer); resolvePromise(frame); });
      this.send({ id, type, ...extra });
    });
  }
  async prompt(message: string): Promise<Frame> {
    const before = this.lines.length;
    const response = await this.request("prompt", { message });
    assert.equal(response.success, true, JSON.stringify(response));
    if (message.startsWith("/")) {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
        const tail = this.lines.slice(before);
        const error = tail.find(f => f.type === "extension_error");
        if (error) throw new Error(`Extension error: ${JSON.stringify(error)}`);
        if (tail.some(f => f.type === "extension_ui_request" && f.method === "notify" && String(f.message).includes("state:")) || Date.now() > deadline - 7000) return response;
      }
      return response;
    }
    const start = this.lines.length;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 20));
      const tail = this.lines.slice(start);
      if (tail.some(f => f.type === "extension_error")) {
        const error = tail.find(f => f.type === "extension_error");
        throw new Error(`Extension error: ${JSON.stringify(error)}`);
      }
      const settled = tail.findIndex(f => f.type === "agent_settled");
      const queued = tail.find(f => f.type === "queue_update");
      if (settled >= 0 || queued || tail.some(f => f.type === "extension_ui_request" && f.method === "notify" && String(f.message).includes("state:"))) {
        await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
        return tail.at(-1) ?? response;
      }
    }
    throw new Error(`Prompt did not settle: ${message}\n${JSON.stringify(this.lines.slice(-10))}\n${this.stderr}`);
  }
  notifications(): Frame[] { return this.lines.filter(f => f.type === "extension_ui_request" && f.method === "notify"); }
  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = new Promise<void>(resolvePromise => this.child.once("exit", () => resolvePromise()));
    this.child.stdin.end();
    this.child.kill("SIGTERM");
    await Promise.race([exited, new Promise(resolvePromise => setTimeout(resolvePromise, 2000))]);
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill("SIGKILL");
      await exited;
    }
  }
}

async function waitForDiscoveries(home: string, count: number): Promise<void> {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const events = await readFile(join(home, "events.txt"), "utf8").catch(() => "");
    if (events.split("\n").filter(line => line.startsWith("discovered:")).length >= count) return;
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
  }
  throw new Error(`Resource discovery did not reach ${count} passes`);
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await readFile(path, "utf8").catch(() => "")) return;
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function main(): Promise<void> {
  const version = await new Promise<string>((resolvePromise, reject) => {
    const child = spawn(step, ["--version"]);
    let output = ""; child.stdout.on("data", d => { output += d; }); child.on("exit", code => code === 0 ? resolvePromise(output.trim()) : reject(new Error(output)));
  });
  assert.match(version, /0\.3\.1/);
  const home = await mkdtemp(join(tmpdir(), "spaces-smoke-home-"));
  const workspace = await mkdtemp(join(tmpdir(), "spaces-smoke-workspace-"));
  const workspace2 = await mkdtemp(join(tmpdir(), "spaces-smoke-workspace-2-"));
  const untrusted = await mkdtemp(join(tmpdir(), "spaces-smoke-untrusted-"));
  const inputs = join(home, "inputs");
  const clients: Rpc[] = [];
  try {
    await mkdir(join(home, ".stepcode/agent"), { recursive: true });
    await writeFile(join(home, ".stepcode/agent/settings.json"), "{}\n");
    const probe = join(home, "prompt-probe.ts");
    await writeFile(probe, `import { appendFile, writeFile } from "node:fs/promises"; export default function(pi) { pi.on("session_start", async (event) => { await writeFile(process.env.SMOKE_READY_FILE, "ready"); await appendFile(process.env.SMOKE_EVENTS_FILE, event.reason + "\\n"); }); pi.on("resources_discover", async (event) => { await appendFile(process.env.SMOKE_EVENTS_FILE, "discovered:" + event.reason + "\\n"); }); pi.on("before_agent_start", async (event, ctx) => { await writeFile(process.env.SMOKE_PROMPT_FILE, event.systemPrompt); ctx.abort(); }); }\n`);
    await mkdir(join(inputs, "skills/ui-review"), { recursive: true });
    await mkdir(join(inputs, "skills/accessibility"), { recursive: true });
    await writeFile(join(inputs, "skills/ui-review/SKILL.md"), "---\nname: ui-review\ndescription: Review UI changes\n---\nReview UI states.\n");
    await writeFile(join(inputs, "skills/accessibility/SKILL.md"), "---\nname: accessibility\ndescription: Check accessibility\n---\nCheck labels and contrast.\n");
    await writeFile(join(inputs, "AGENTS.md"), "# Smoke SPACE\n\nSPACE_SMOKE_MARKER\n");
    await writeFile(join(inputs, "SECOND.md"), "# Second SPACE\n\nSECOND_SPACE_MARKER\n");
    await writeFile(join(inputs, "WORKSPACE2.md"), "# Workspace two\n\nWORKSPACE_TWO_MARKER\n");
    const rpc = new Rpc(home, workspace, true, probe); clients.push(rpc);
    await waitForFile(join(home, "ready.txt"));
    const commands = await rpc.request("get_commands");
    assert.equal(commands.success, true, JSON.stringify(commands));
    assert.ok(commands.data.commands.some((command: Frame) => command.name === "space"), "space command not registered");
    await rpc.prompt(`/space create smoke --agents ${inputs}/AGENTS.md --skills ${inputs}/skills --name Smoke`);
    const manifest = JSON.parse(await readFile(join(workspace, ".stepcode/spaces/smoke/space.json"), "utf8"));
    assert.equal(manifest.id, "smoke");
    assert.equal(JSON.parse(await readFile(join(workspace, ".stepcode/spaces/default.json"), "utf8")).defaultSpaceId, "smoke");
    await rpc.prompt(`/space create second --agents ${inputs}/SECOND.md --skills ${inputs}/skills --name Second`);
    await rpc.prompt("/space smoke");
    await waitForDiscoveries(home, 2);
    await rpc.prompt("/space status");
    const status = rpc.notifications().map(f => String(f.message)).filter(message => message.includes("state:")).at(-1);
    assert.ok(status && status.includes("state: active"), `Expected active status, got: ${status}\n${rpc.notifications().map(f => f.message).join("\n")}\n${JSON.stringify((await rpc.request("get_entries")).data.entries.filter((e: Frame) => e.customType === "stepcode.spaces"))}`);
    assert.ok(status.includes("ui-review") && status.includes("accessibility"), `Missing loaded skills: ${status}`);
    const lifecycle = await readFile(join(home, "events.txt"), "utf8");
    assert.ok(lifecycle.split("\n").filter(line => line === "reload").length >= 1, "Activation did not reload the real host");
    await rpc.prompt("/space second");
    await waitForDiscoveries(home, 3);
    await rpc.prompt("/space status");
    const secondStatus = rpc.notifications().map(f => String(f.message)).filter(message => message.includes("state:")).at(-1);
    assert.ok(secondStatus?.includes("state: active") && secondStatus.includes("current: second"), `Switch failed: ${secondStatus}`);
    await rpc.prompt("Reply with the literal SMOKE_AGENT_OK only.");
    const systemPrompt = await readFile(join(home, "prompt.txt"), "utf8");
    assert.equal(systemPrompt.match(/SECOND_SPACE_MARKER/g)?.length, 1, "Active SPACE AGENTS.md must appear exactly once in the host system prompt");
    assert.ok(!systemPrompt.includes("SPACE_SMOKE_MARKER"), "Previous SPACE instructions remained in the host system prompt");
    await rpc.prompt("/space previous");
    await waitForDiscoveries(home, 4);
    await rpc.prompt("/space status");
    assert.ok(rpc.notifications().map(f => String(f.message)).filter(message => message.includes("state:")).at(-1)?.includes("current: smoke"), "Previous SPACE was not restored");

    const rpc2 = new Rpc(home, workspace2, true, probe); clients.push(rpc2);
    await rpc2.prompt(`/space create smoke --agents ${inputs}/WORKSPACE2.md --skills ${inputs}/skills --name Smoke`);
    await rpc2.prompt("/space smoke");
    await waitForDiscoveries(home, 6);
    await rpc2.prompt("/space status");
    const status2 = rpc2.notifications().map(f => String(f.message)).filter(message => message.includes("state:")).at(-1);
    assert.ok(status2?.includes("state: active") && status2.includes("ui-review"), `Second workspace failed: ${status2}`);
    const entries2 = (await rpc2.request("get_entries")).data.entries.filter((entry: Frame) => entry.customType === "stepcode.spaces");
    const current2 = entries2.map((entry: Frame) => entry.data?.state).filter((state: Frame) => state?.status === "active").at(-1);
    assert.equal(current2.current.workspaceRoot, await realpath(workspace2));
    assert.equal(current2.current.id, "smoke");
    const snapshot1 = await loadSnapshot(asWorkspaceRoot(await realpath(workspace)), asSpaceId("smoke"), ".stepcode");
    const snapshot2 = await loadSnapshot(asWorkspaceRoot(await realpath(workspace2)), asSpaceId("smoke"), ".stepcode");
    assert.notEqual(snapshot1.digest, snapshot2.digest);

    await mkdir(join(untrusted, ".stepcode/skills/force"), { recursive: true });
    await writeFile(join(untrusted, ".stepcode/skills/force/SKILL.md"), "---\nname: force\ndescription: Force trust resolution\n---\n");
    const rpc3 = new Rpc(home, untrusted, false); clients.push(rpc3);
    await rpc3.prompt("/space default");
    assert.ok(rpc3.notifications().some(frame => String(frame.message).includes("project_untrusted")), "Untrusted default command was not rejected");
    await assert.rejects(readFile(join(untrusted, ".stepcode/spaces/default.json")));
    console.log("PASS: Step Code 0.3.1 RPC registration, create, first default, real reload, status, two skills, exact AGENTS.md injection, switching, previous, workspace isolation, and trust rejection");
  } finally {
    for (const client of clients) await client.close();
    await rm(home, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    await rm(workspace2, { recursive: true, force: true });
    await rm(untrusted, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
