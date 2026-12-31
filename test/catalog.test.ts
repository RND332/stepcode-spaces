import { execFileSync } from "node:child_process";
import { chmod, link, lstat, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeDigest, contained, createProfileSpace, createSpace, discoverSkillSources, loadSnapshot, readDefault, scanCatalog, writeDefault } from "../src/catalog";
import { asSpaceId, asWorkspaceRoot } from "../src/types";

let root: string;
let ws: ReturnType<typeof asWorkspaceRoot>;
let source: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "spaces-test-")); ws = asWorkspaceRoot(root);
  source = join(root, "source"); await mkdir(source);
  await writeFile(join(source, "AGENTS.md"), "# Instructions\n");
  for (const name of ["alpha", "beta"]) {
    await mkdir(join(source, name));
    await writeFile(join(source, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\nBody ${name}\n`);
  }
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const input = (id = "frontend") => ({ id: asSpaceId(id), name: "Frontend", description: "UI work", agentsMd: Buffer.from("# UI\n"), skillSources: [source] });

describe("catalog", () => {
  it("validates ids, manifest paths, and containment", async () => {
    expect(await scanCatalog(ws, ".stepcode")).toEqual({ entries: [], diagnostic: null });
    expect(contained(root, join(root, ".stepcode/spaces/frontend"))).toBe(true);
    expect(contained(root, join(root, "../escape"))).toBe(false);
    await expect(createSpace(ws, ".stepcode", input("Bad"))).rejects.toMatchObject({ code: "invalid_space_id" });
    await expect(createSpace(ws, ".stepcode", input("create"))).rejects.toMatchObject({ code: "invalid_space_id" });
  });
  it("creates atomically, installs first default, and does not replace it", async () => {
    const first = await createSpace(ws, ".stepcode", input());
    expect(first.defaultInstalled).toBe(true);
    expect((await readDefault(ws, ".stepcode")).kind).toBe("valid");
    expect((await lstat(join(root, ".stepcode/spaces/default.json"))).nlink).toBe(1);
    expect((await loadSnapshot(ws, asSpaceId("frontend"), ".stepcode")).digest).toBe(first.snapshot.digest);
    expect((await scanCatalog(ws, ".stepcode")).entries.map(e => e.value)).toEqual(["frontend"]);
    await writeDefault(ws, ".stepcode", null);
    const second = await createSpace(ws, ".stepcode", input("other"));
    expect(second.defaultInstalled).toBe(true);
    expect(await readDefault(ws, ".stepcode")).toMatchObject({ kind: "valid", pointer: { defaultSpaceId: "other" } });
  });
  it("rejects existing ids and duplicate skill names without changing the winner", async () => {
    await createSpace(ws, ".stepcode", input());
    await expect(createSpace(ws, ".stepcode", input())).rejects.toMatchObject({ code: "space_exists" });
    await writeFile(join(source, "beta", "SKILL.md"), "---\nname: alpha\ndescription: duplicate\n---\n");
    await expect(createSpace(ws, ".stepcode", input("other"))).rejects.toMatchObject({ code: "duplicate_skill_name" });
    expect((await readdir(join(root, ".stepcode/spaces"))).some(n => n.startsWith(".tmp-create"))).toBe(false);
  });
  it("detects drift and pointer corruption", async () => {
    const created = await createSpace(ws, ".stepcode", input());
    await writeFile(join(root, ".stepcode/spaces/frontend/AGENTS.md"), "changed");
    await expect(loadSnapshot(ws, asSpaceId("frontend"), ".stepcode", created.snapshot.digest)).rejects.toMatchObject({ code: "snapshot_mismatch" });
    await writeFile(join(root, ".stepcode/spaces/default.json"), "bad json");
    expect(await readDefault(ws, ".stepcode")).toEqual({ kind: "invalid", code: "invalid_default" });
  });
  it("rejects escaping symlinks and oversized AGENTS.md", async () => {
    const outside = join(root, "outside"); await mkdir(outside);
    await symlink(outside, join(root, ".stepcode-link"));
    const badRoot = asWorkspaceRoot(root);
    await mkdir(join(root, ".stepcode")); await symlink(outside, join(root, ".stepcode/spaces"));
    await expect(createSpace(badRoot, ".stepcode", input())).rejects.toMatchObject({ code: "path_escape" });
    await rm(join(root, ".stepcode"), { recursive: true });
    await expect(createSpace(ws, ".stepcode", { ...input(), agentsMd: Buffer.alloc(1024 * 1024 + 1) })).rejects.toMatchObject({ code: "invalid_agents_md" });
  });
  it("isolates the same id in two physical workspaces", async () => {
    const otherRoot = await mkdtemp(join(root, "other-workspace-"));
    const other = asWorkspaceRoot(otherRoot);
    const a = await createSpace(ws, ".stepcode", input());
    const b = await createSpace(other, ".stepcode", { ...input(), agentsMd: Buffer.from("# Other\n") });
    expect(a.snapshot.digest).not.toBe(b.snapshot.digest);
    expect((await loadSnapshot(ws, asSpaceId("frontend"), ".stepcode")).ref.workspaceRoot).toBe(root);
    expect((await loadSnapshot(other, asSpaceId("frontend"), ".stepcode")).ref.workspaceRoot).toBe(otherRoot);
  });
  it("computes stable length-framed digests independent of file order", async () => {
    const files = [{ relativePath: "skills/z/a", bytes: Buffer.from("a") }, { relativePath: "skills/a/b", bytes: Buffer.from("b") }];
    const digest = computeDigest(Buffer.from("{}"), "AGENTS.md", Buffer.from("x"), files);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(computeDigest(Buffer.from("{}"), "AGENTS.md", Buffer.from("x"), [...files].reverse())).toBe(digest);
    expect(computeDigest(Buffer.from("{}"), "AGENTS.md", Buffer.from("y"), files)).not.toBe(digest);
    expect(await readFile(join(root, "source/AGENTS.md"), "utf8")).toBe("# Instructions\n");
    expect(computeDigest(Buffer.from("{}"), "AGENTS.md", Buffer.from("x"), [{ relativePath: "skills/a/SKILL.md", bytes: Buffer.from("a") }])).toBe("80321eb3e70bfed62182863affa582c9b9180609427a76f6c45b2913b4586219");
  });
  it("allows one concurrent creator and cleans the losing staging directory", async () => {
    const results = await Promise.allSettled([createSpace(ws, ".stepcode", input()), createSpace(ws, ".stepcode", input())]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect((await readdir(join(root, ".stepcode/spaces"))).filter(name => name.startsWith(".tmp-create"))).toEqual([]);
    expect((await scanCatalog(ws, ".stepcode")).entries.map(entry => entry.value)).toEqual(["frontend"]);
  });
  it("recovers a stale creation lock left by a crashed process", async () => {
    const locks = join(root, ".stepcode/spaces/.locks");
    await mkdir(locks, { recursive: true });
    await writeFile(join(locks, "frontend.create"), JSON.stringify({ pid: 99999999, nonce: "stale" }));
    const created = await createSpace(ws, ".stepcode", input());
    expect(created.snapshot.manifest.id).toBe("frontend");
    expect((await readdir(locks)).filter(name => name.endsWith(".create"))).toEqual([]);
  });
  it("recovers an atomic first-default pointer left with a temporary hard link", async () => {
    await createSpace(ws, ".stepcode", input());
    const pointer = join(root, ".stepcode/spaces/default.json");
    await link(pointer, join(root, ".stepcode/spaces/.tmp-default-crashed"));
    expect((await lstat(pointer)).nlink).toBe(2);
    expect((await readDefault(ws, ".stepcode")).kind).toBe("valid");
    expect((await lstat(pointer)).nlink).toBe(1);
  });
  it("releases the creation lock when staging setup fails", async () => {
    const spaces = join(root, ".stepcode/spaces");
    const locks = join(spaces, ".locks");
    await mkdir(locks, { recursive: true });
    await chmod(spaces, 0o500);
    try { await expect(createSpace(ws, ".stepcode", input())).rejects.toMatchObject({ code: "space_unavailable" }); }
    finally { await chmod(spaces, 0o700); }
    expect((await readdir(locks)).filter(name => name.endsWith(".create"))).toEqual([]);
    await expect(createSpace(ws, ".stepcode", input())).resolves.toMatchObject({ snapshot: { manifest: { id: "frontend" } } });
  });
  it("rejects nested symlinks and special files without publishing a SPACE", async () => {
    await symlink(join(root, "source/alpha/SKILL.md"), join(source, "alpha/link.md"));
    await expect(createSpace(ws, ".stepcode", input())).rejects.toMatchObject({ code: "path_escape" });
    await rm(join(source, "alpha/link.md"));
    execFileSync("mkfifo", [join(source, "alpha/pipe")]);
    await expect(createSpace(ws, ".stepcode", input())).rejects.toMatchObject({ code: "special_file" });
    expect((await readdir(join(root, ".stepcode/spaces"))).some(name => name.startsWith(".tmp-create"))).toBe(false);
  });
  it("rejects traversal in manifests and duplicate profile skill names before publication", async () => {
    await createSpace(ws, ".stepcode", input());
    const manifestPath = join(root, ".stepcode/spaces/frontend/space.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.skills = ["../outside"];
    await writeFile(manifestPath, JSON.stringify(manifest));
    await expect(loadSnapshot(ws, asSpaceId("frontend"), ".stepcode")).rejects.toMatchObject({ code: "invalid_manifest" });
    await expect(createProfileSpace(ws, ".stepcode", {
      id: asSpaceId("profile"), name: "Profile", description: "", agentsMd: "# Profile",
      skills: [
        { name: "same", description: "One", instructions: "One" },
        { name: "same", description: "Two", instructions: "Two" },
      ], activate: false,
    })).rejects.toMatchObject({ code: "duplicate_skill_name" });
  });
  it("discovers selectable skill sources without copying them", async () => {
    const skills = await discoverSkillSources([source]);
    expect(skills.map(skill => skill.name)).toEqual(["alpha", "beta"]);
    expect(skills.map(skill => skill.sourcePath)).toEqual([join(source, "alpha"), join(source, "beta")]);
  });
  it("preserves the previous pointer when a pointer write fails", async () => {
    await createSpace(ws, ".stepcode", input());
    await createSpace(ws, ".stepcode", input("other"));
    const pointerPath = join(root, ".stepcode/spaces/default.json");
    const before = await readFile(pointerPath);
    await chmod(join(root, ".stepcode/spaces"), 0o500);
    try { await expect(writeDefault(ws, ".stepcode", asSpaceId("other"))).rejects.toMatchObject({ code: "pointer_write_failed" }); }
    finally { await chmod(join(root, ".stepcode/spaces"), 0o700); }
    expect(await readFile(pointerPath)).toEqual(before);
  });
  it("enforces the 100-skill and 10-MiB-per-skill limits", async () => {
    const many = join(root, "many"); await mkdir(many);
    for (let i = 0; i < 101; i++) {
      await mkdir(join(many, `skill-${i}`));
      await writeFile(join(many, `skill-${i}/SKILL.md`), `---\nname: skill-${i}\ndescription: Skill ${i}\n---\n`);
    }
    await expect(createSpace(ws, ".stepcode", { ...input(), skillSources: [many] })).rejects.toMatchObject({ code: "skill_limit_exceeded" });
    await writeFile(join(source, "alpha/large.bin"), Buffer.alloc(10 * 1024 * 1024));
    await expect(createSpace(ws, ".stepcode", input())).rejects.toMatchObject({ code: "skill_too_large" });
  });
  it("rejects symlinked AGENTS.md parents and deduplicates overlapping skill roots", async () => {
    await createSpace(ws, ".stepcode", input());
    const space = join(root, ".stepcode/spaces/frontend");
    const manifestPath = join(space, "space.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.skills = ["skills", "skills/alpha"];
    await writeFile(manifestPath, JSON.stringify(manifest));
    expect((await loadSnapshot(ws, asSpaceId("frontend"), ".stepcode")).skills.map(skill => skill.name)).toEqual(["alpha", "beta"]);
    const outside = join(root, "outside-agents"); await mkdir(outside);
    await writeFile(join(outside, "AGENTS.md"), "# Outside\n");
    await symlink(outside, join(space, "linked"));
    manifest.agentsMd = "linked/AGENTS.md";
    await writeFile(manifestPath, JSON.stringify(manifest));
    await expect(loadSnapshot(ws, asSpaceId("frontend"), ".stepcode")).rejects.toMatchObject({ code: "path_escape" });
  });
});
