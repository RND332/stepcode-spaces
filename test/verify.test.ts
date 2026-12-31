import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareLoadedSkills, verifyBase } from "../src/verify";
import { asDigest, asSpaceId, asWorkspaceRoot, type Snapshot } from "../src/types";

const root = "/workspace";
const snapshot: Snapshot = {
  ref: { workspaceRoot: asWorkspaceRoot(root), id: asSpaceId("frontend"), digest: asDigest("a".repeat(64)) },
  manifest: { schemaVersion: 1, id: asSpaceId("frontend"), name: "Frontend", description: "UI", agentsMd: "AGENTS.md", skills: ["skills"] },
  agentsMdBytes: Buffer.from("# UI"), agentsMdText: "# UI", digest: asDigest("a".repeat(64)),
  manifestBytes: Buffer.from("{}"),
  skillPaths: ["/workspace/.stepcode/spaces/frontend/skills/ui"],
  skills: [{ name: "ui", description: "Review UI", skillFilePath: "/nonexistent/SKILL.md", baseDir: "/nonexistent" }],
  skillFiles: [],
};

describe("verification", () => {
  it("fails closed on absent or malformed prompt metadata", async () => {
    expect(await compareLoadedSkills(snapshot, undefined, "/workspace/.stepcode/spaces")).toMatchObject({ verified: false, code: "discovery_failed" });
    expect(await compareLoadedSkills(snapshot, { skills: [] }, "/workspace/.stepcode/spaces")).toMatchObject({ verified: false, code: "skill_metadata_mismatch" });
    expect(await compareLoadedSkills(snapshot, { skills: [{ name: "ui", description: "Review UI" }] }, "/workspace/.stepcode/spaces")).toMatchObject({ verified: false, code: "skill_metadata_mismatch" });
  });
  it("detects residual SPACE skills for base setup", async () => {
    expect(await verifyBase({ skills: [{ name: "ui", description: "Review UI", filePath: "/workspace/.stepcode/spaces/frontend/skills/ui/SKILL.md" }] }, "base", "/workspace/.stepcode/spaces")).toMatchObject({ verified: false, code: "unexpected_space_skill" });
    expect(await verifyBase({ skills: [] }, "base", "/workspace/.stepcode/spaces")).toMatchObject({ verified: true, snapshot: null });
    expect(await verifyBase({ skills: [] }, "<!-- stepcode-spaces:x:begin -->", "/workspace/.stepcode/spaces")).toMatchObject({ verified: false, code: "base_resources_unhealthy" });
    expect(await verifyBase(undefined, "base", "/workspace/.stepcode/spaces")).toMatchObject({ verified: false, code: "base_resources_unhealthy" });
  });
  it("rejects duplicate names, changed descriptions, missing paths, and wrong paths", async () => {
    const skill = { name: "ui", description: "Review UI" };
    expect(await compareLoadedSkills(snapshot, { skills: [skill, skill] }, "/workspace/.stepcode/spaces")).toMatchObject({ verified: false, code: "skill_metadata_mismatch" });
    expect(await compareLoadedSkills(snapshot, { skills: [{ ...skill, filePath: "/nonexistent/SKILL.md", baseDir: "/nonexistent", description: "Changed" }] }, "/workspace/.stepcode/spaces")).toMatchObject({ verified: false, code: "skill_metadata_mismatch" });
    expect(await compareLoadedSkills(snapshot, { skills: [{ ...skill, filePath: "/wrong/SKILL.md", baseDir: "/wrong" }] }, "/workspace/.stepcode/spaces")).toMatchObject({ verified: false, code: "skill_metadata_mismatch" });
  });
  it("reports unexpected catalog-owned skills", async () => {
    const empty = { ...snapshot, skills: [], skillPaths: [] };
    expect(await compareLoadedSkills(empty, { skills: [{ name: "old", description: "Old", filePath: "/workspace/.stepcode/spaces/old/skills/ui/SKILL.md", baseDir: "/workspace/.stepcode/spaces/old/skills/ui" }] }, "/workspace/.stepcode/spaces")).toMatchObject({ verified: false, code: "unexpected_space_skill" });
  });
  it("verifies canonical filePath and baseDir metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "spaces-verify-"));
    try {
      const dir = join(root, "skill"); await mkdir(dir);
      const filePath = join(dir, "SKILL.md"); await writeFile(filePath, "body");
      const real = { ...snapshot, skillPaths: [dir], skills: [{ name: "ui", description: "Review UI", skillFilePath: filePath, baseDir: dir }] };
      expect(await compareLoadedSkills(real, { skills: [{ name: "ui", description: "Review UI", filePath, baseDir: dir }] }, join(root, "catalog"))).toMatchObject({ verified: true, loadedSpaceSkills: [{ name: "ui" }] });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("does not canonicalize catalog paths during untrusted base verification", async () => {
    const root = await mkdtemp(join(tmpdir(), "spaces-verify-untrusted-"));
    try {
      const catalog = join(root, "catalog");
      const outside = join(root, "outside");
      await mkdir(outside);
      await symlink(outside, catalog);
      const filePath = join(outside, "SKILL.md");
      await writeFile(filePath, "body");
      const result = await verifyBase({ skills: [{ name: "ui", description: "Review UI", filePath, baseDir: outside }] }, "base", catalog, undefined, false);
      expect(result).toMatchObject({ verified: true, snapshot: null });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
