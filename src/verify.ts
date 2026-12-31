import { realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import type { HostSkillView, PromptOptionsView, Snapshot, VerificationResult } from "./types";
import { contained } from "./catalog";

async function canonical(path: string): Promise<string | null> {
  try { return await realpath(path); } catch { return null; }
}

async function ownedSkill(skill: HostSkillView, catalogRoot: string, canonicalize: boolean): Promise<boolean> {
  for (const path of [skill.filePath, skill.baseDir]) {
    if (!path) continue;
    if (contained(resolve(catalogRoot), resolve(path))) return true;
    if (!canonicalize) continue;
    const resolved = await canonical(path);
    if (resolved && contained(await canonical(catalogRoot) ?? catalogRoot, resolved)) return true;
  }
  return false;
}

export async function collectResidualSkills(promptOptions: PromptOptionsView | undefined, catalogRoot: string, canonicalize = true): Promise<HostSkillView[]> {
  if (!promptOptions || !Array.isArray(promptOptions.skills)) return [];
  const residual: HostSkillView[] = [];
  for (const skill of promptOptions.skills) if (await ownedSkill(skill, catalogRoot, canonicalize)) residual.push(skill);
  return residual;
}

export async function compareLoadedSkills(snapshot: Snapshot, promptOptions: PromptOptionsView | undefined, catalogRoot: string): Promise<VerificationResult> {
  if (!promptOptions || !Array.isArray(promptOptions.skills)) {
    return { verified: false, code: "discovery_failed", message: "Loaded skill metadata is unavailable.", residualSpaceSkills: [] };
  }
  const residual: HostSkillView[] = [];
  for (const skill of promptOptions.skills) if (await ownedSkill(skill, catalogRoot, true)) residual.push(skill);
  const loaded = [];
  for (const expected of snapshot.skills) {
    const matches = promptOptions.skills.filter(skill => skill.name === expected.name);
    if (matches.length !== 1) return { verified: false, code: "skill_metadata_mismatch", message: `Expected one loaded skill named ${expected.name}.`, residualSpaceSkills: residual };
    const skill = matches[0]!;
    if (typeof skill.filePath !== "string" || typeof skill.baseDir !== "string") {
      return { verified: false, code: "skill_metadata_mismatch", message: "Loaded skill path metadata is missing.", residualSpaceSkills: residual };
    }
    const [filePath, baseDir, expectedFile, expectedBase] = await Promise.all([
      canonical(skill.filePath), canonical(skill.baseDir), canonical(expected.skillFilePath), canonical(expected.baseDir),
    ]);
    if (!filePath || !baseDir || filePath !== expectedFile || baseDir !== expectedBase) {
      return { verified: false, code: "skill_metadata_mismatch", message: `Loaded path mismatch for ${expected.name}.`, residualSpaceSkills: residual };
    }
    if (skill.description !== expected.description) {
      return { verified: false, code: "skill_metadata_mismatch", message: `Loaded description mismatch for ${expected.name}.`, residualSpaceSkills: residual };
    }
    loaded.push(expected);
  }
  const expectedFiles = new Set(await Promise.all(snapshot.skills.map(skill => canonical(skill.skillFilePath))));
  for (const skill of residual) {
    const path = skill.filePath ? await canonical(skill.filePath) : null;
    if (!path || !expectedFiles.has(path)) {
      return { verified: false, code: "unexpected_space_skill", message: "Unexpected SPACE skills remain loaded.", residualSpaceSkills: residual };
    }
  }
  return { verified: true, snapshot, loadedSpaceSkills: loaded, residualSpaceSkills: [] };
}

export async function verifyBase(
  promptOptions: PromptOptionsView | undefined,
  systemPrompt: string | undefined,
  catalogRoot: string,
  promptHasSpaceBlock?: boolean,
  canonicalize = true,
): Promise<VerificationResult> {
  if (!promptOptions || !Array.isArray(promptOptions.skills)) {
    return { verified: false, code: "base_resources_unhealthy", message: "Base resource metadata is unavailable.", residualSpaceSkills: [] };
  }
  const residual: HostSkillView[] = [];
  for (const skill of promptOptions.skills) if (await ownedSkill(skill, catalogRoot, canonicalize)) residual.push(skill);
  if (residual.length) return { verified: false, code: "unexpected_space_skill", message: "SPACE skills remain loaded for the base setup.", residualSpaceSkills: residual };
  if ((promptHasSpaceBlock ?? systemPrompt?.includes("<!-- stepcode-spaces:")) === true) {
    return { verified: false, code: "base_resources_unhealthy", message: "A SPACE instruction block remains in the prompt.", residualSpaceSkills: residual };
  }
  return { verified: true, snapshot: null, loadedSpaceSkills: [], residualSpaceSkills: [] };
}

export function isPathWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && path !== "");
}
