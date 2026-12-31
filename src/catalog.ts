import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse, stringify } from "yaml";
import { parseSpaceId } from "./state";
import {
  SpaceError, asDigest, asSpaceId, type CreateProfileInput, type CreateSpaceInput,
  type CreateSpaceResult, type DefaultPointer, type DefaultReadResult, type Digest, type ExpectedSkill,
  type Snapshot, type SpaceId, type SpaceManifest, type WorkspaceRoot,
} from "./types";

const AGENTS_LIMIT = 1024 * 1024;
const SKILL_LIMIT = 10 * 1024 * 1024;
const MAX_SKILLS = 100;
const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";

export function catalogPath(root: WorkspaceRoot, configDirName: string): string {
  return join(root, configDirName, "spaces");
}

export function contained(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path !== "" && !path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path);
}

export function validateRelativePath(value: string): string {
  if (!value || isAbsolute(value) || value.includes("\\") || value.includes("\0") || value.split("/").some(part => !part || part === "." || part === "..")) {
    throw new SpaceError("path_escape", "Manifest paths must stay inside the SPACE.");
  }
  return value;
}

async function readRegular(path: string, limit: number, code: "invalid_agents_md" | "invalid_skill" | "invalid_manifest"): Promise<Buffer> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new SpaceError("path_escape", "Symbolic links are not allowed.");
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new SpaceError(code, "Expected a regular file.");
    if (stat.nlink !== 1) throw new SpaceError("special_file", "Hard links are not allowed.");
    if (stat.size > limit) throw new SpaceError(code === "invalid_agents_md" ? "invalid_agents_md" : code === "invalid_manifest" ? "invalid_manifest" : "skill_too_large", "File exceeds its size limit.");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new SpaceError(code, "File changed while it was read.");
      offset += bytesRead;
    }
    return bytes;
  } finally { await handle.close(); }
}

async function directory(path: string): Promise<void> {
  let stat;
  try { stat = await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new SpaceError("path_escape", "Symbolic links are not allowed in the catalog.");
    throw error;
  }
  if (stat.isSymbolicLink()) throw new SpaceError("path_escape", "Symbolic links are not allowed in the catalog.");
  if (!stat.isDirectory()) throw new SpaceError("special_file", "Expected a directory.");
}

async function ensureCatalog(root: WorkspaceRoot, configDirName: string, create: boolean): Promise<string> {
  if (!isAbsolute(root) || !configDirName || configDirName.includes("/") || configDirName.includes("\\") || configDirName === "." || configDirName === "..") {
    throw new SpaceError("path_escape", "Invalid catalog root.");
  }
  const catalog = catalogPath(root, configDirName);
  const config = join(root, configDirName);
  for (const path of [config, catalog]) {
    try {
      await directory(path);
      const canonical = await realpath(path);
      if (!contained(root, canonical) || !contained(await realpath(root), canonical)) throw new SpaceError("path_escape", "Catalog escapes the workspace.");
    } catch (error) {
      if (isMissing(error) && create) await mkdir(path, { mode: 0o700 });
      else throw error;
    }
  }
  return catalog;
}

async function spaceRoot(root: WorkspaceRoot, id: SpaceId, configDirName: string): Promise<string> {
  const catalog = await ensureCatalog(root, configDirName, false);
  const target = join(catalog, id);
  await directory(target);
  if (!contained(root, await realpath(target))) throw new SpaceError("path_escape", "SPACE escapes the workspace.");
  return target;
}

async function managedPath(space: string, relativePath: string, finalKind: "file" | "directory"): Promise<string> {
  let current = space;
  const parts = relativePath.split("/");
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]!);
    const stat = await lstat(current);
    if (stat.isSymbolicLink()) throw new SpaceError("path_escape", "Symbolic links are not allowed.");
    const final = i === parts.length - 1;
    if (!final && !stat.isDirectory()) throw new SpaceError("special_file", "Expected a directory.");
    if (final && finalKind === "directory" && !stat.isDirectory()) throw new SpaceError("special_file", "Expected a directory.");
    if (final && finalKind === "file" && !stat.isFile()) throw new SpaceError("special_file", "Expected a regular file.");
  }
  if (!contained(space, await realpath(current))) throw new SpaceError("path_escape", "Managed path escapes the SPACE.");
  return current;
}

export function validateSpaceManifest(value: unknown, id?: SpaceId): SpaceManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SpaceError("invalid_manifest", "Manifest must be an object.");
  const raw = value as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (keys.length !== 6 || keys.some(key => !["schemaVersion", "id", "name", "description", "agentsMd", "skills"].includes(key))) throw new SpaceError("invalid_manifest", "Manifest fields are invalid.");
  if (raw.schemaVersion !== 1 || typeof raw.id !== "string") throw new SpaceError("invalid_manifest", "Unsupported manifest schema.");
  const parsedId = parseSpaceId(raw.id);
  if (id && parsedId !== id) throw new SpaceError("invalid_manifest", "Manifest id does not match its directory.");
  if (typeof raw.name !== "string" || !raw.name.trim() || raw.name.length > 200 || typeof raw.description !== "string" || raw.description.length > 2000 || typeof raw.agentsMd !== "string" || !Array.isArray(raw.skills) || raw.skills.length === 0) {
    throw new SpaceError("invalid_manifest", "Manifest fields are invalid.");
  }
  const skills = raw.skills.map(path => {
    if (typeof path !== "string") throw new SpaceError("invalid_manifest", "Skill paths must be strings.");
    try { return validateRelativePath(path); } catch { throw new SpaceError("invalid_manifest", "Invalid skill path."); }
  });
  if (new Set(skills).size !== skills.length) throw new SpaceError("invalid_manifest", "Duplicate skill paths.");
  let agentsMd: string;
  try { agentsMd = validateRelativePath(raw.agentsMd); } catch { throw new SpaceError("invalid_manifest", "Invalid AGENTS.md path."); }
  return { schemaVersion: 1, id: parsedId, name: raw.name, description: raw.description, agentsMd, skills };
}

function digestRecord(hash: ReturnType<typeof createHash>, kind: string, path: string, bytes: Buffer): void {
  const k = Buffer.from(kind), p = Buffer.from(path);
  const kLength = Buffer.alloc(4); kLength.writeUInt32BE(k.length); hash.update(kLength); hash.update(k);
  const pLength = Buffer.alloc(4); pLength.writeUInt32BE(p.length); hash.update(pLength); hash.update(p);
  const length = Buffer.alloc(8); length.writeBigUInt64BE(BigInt(bytes.length)); hash.update(length); hash.update(bytes);
}

export function computeDigest(manifestBytes: Buffer, agentsPath: string, agentsBytes: Buffer, files: readonly { relativePath: string; bytes: Buffer }[]): Digest {
  const hash = createHash("sha256").update("stepcode-spaces-snapshot-v1\0");
  const sorted = [...files].sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
  const count = Buffer.alloc(4); count.writeUInt32BE(sorted.length + 2); hash.update(count);
  digestRecord(hash, "manifest", "space.json", manifestBytes);
  digestRecord(hash, "agents", agentsPath, agentsBytes);
  for (const file of sorted) digestRecord(hash, "skill", file.relativePath, file.bytes);
  return asDigest(hash.digest("hex"));
}

function parseSkill(bytes: Buffer): ExpectedSkill {
  const text = bytes.toString("utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) throw new SpaceError("invalid_skill", "SKILL.md requires YAML frontmatter.");
  let value: unknown;
  try { value = parse(match[1]!, { logLevel: "silent" }); } catch { throw new SpaceError("invalid_skill", "SKILL.md frontmatter is invalid."); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SpaceError("invalid_skill", "SKILL.md frontmatter must be a mapping.");
  const raw = value as Record<string, unknown>;
  if (typeof raw.name !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(raw.name) || raw.name.length > 64 || typeof raw.description !== "string" || !raw.description.trim() || raw.description.length > 1024) {
    throw new SpaceError("invalid_skill", "Skill name or description is invalid.");
  }
  return { name: raw.name, description: raw.description, skillFilePath: "", baseDir: "" };
}

async function walkFiles(root: string, current = root): Promise<{ path: string; bytes: Buffer }[]> {
  const out: { path: string; bytes: Buffer }[] = [];
  const visit = async (dir: string): Promise<void> => {
    await directory(dir);
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new SpaceError("path_escape", "Symbolic links are not allowed.");
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) {
        const bytes = await readRegular(path, SKILL_LIMIT, "invalid_skill");
        out.push({ path, bytes });
      } else throw new SpaceError("special_file", "Special files are not allowed.");
    }
  };
  await visit(current);
  return out;
}

async function readSnapshot(space: string, root: WorkspaceRoot, stagedId?: SpaceId): Promise<Snapshot> {
  await directory(space);
  const manifestPath = join(space, "space.json");
  const manifestBytes = await readRegular(manifestPath, AGENTS_LIMIT, "invalid_manifest");
  let raw: unknown;
  try { raw = JSON.parse(manifestBytes.toString("utf8")); } catch { throw new SpaceError("invalid_manifest", "Manifest is not valid JSON."); }
  const manifest = validateSpaceManifest(raw, stagedId ?? asSpaceId(basename(space)));
  const agentsPath = resolve(space, manifest.agentsMd);
  if (!contained(space, agentsPath)) throw new SpaceError("path_escape", "AGENTS.md escapes the SPACE.");
  await managedPath(space, manifest.agentsMd, "file");
  const agentsMdBytes = await readRegular(agentsPath, AGENTS_LIMIT, "invalid_agents_md");
  if (agentsMdBytes.length === 0) throw new SpaceError("invalid_agents_md", "AGENTS.md must not be empty.");
  const seen = new Map<string, string>();
  const processedSkillFiles = new Set<string>();
  const skillFiles: { relativePath: string; bytes: Buffer }[] = [];
  const skills: ExpectedSkill[] = [];
  const skillPaths: string[] = [];
  for (const declared of manifest.skills) {
    const skillRoot = resolve(space, declared);
    if (!contained(space, skillRoot)) throw new SpaceError("path_escape", "Skill path escapes the SPACE.");
    await managedPath(space, declared, "directory");
    const files = await walkFiles(space, skillRoot);
    const skillMds = files.filter(file => basename(file.path) === "SKILL.md");
    if (!skillMds.length) throw new SpaceError("invalid_skill", "Declared skill path contains no SKILL.md.");
    for (const file of skillMds) {
      if (processedSkillFiles.has(file.path)) continue;
      processedSkillFiles.add(file.path);
      if (skills.length >= MAX_SKILLS) throw new SpaceError("skill_limit_exceeded", "A SPACE may contain at most 100 skills.");
      const expected = parseSkill(file.bytes);
      if (seen.has(expected.name)) throw new SpaceError("duplicate_skill_name", `Duplicate skill name: ${expected.name}.`);
      const dir = resolve(file.path, "..");
      const size = files.filter(candidate => candidate.path === dir || candidate.path.startsWith(`${dir}${sep}`)).reduce((sum, candidate) => sum + candidate.bytes.length, 0);
      if (size > SKILL_LIMIT) throw new SpaceError("skill_too_large", "Skill directory exceeds 10 MiB.");
      expected.skillFilePath = file.path; expected.baseDir = dir;
      seen.set(expected.name, file.path); skills.push(expected); skillPaths.push(dir);
    }
    for (const file of files) skillFiles.push({ relativePath: relative(space, file.path).split(sep).join("/"), bytes: file.bytes });
  }
  const unique = new Map(skillFiles.map(file => [file.relativePath, file]));
  const digest = computeDigest(manifestBytes, manifest.agentsMd, agentsMdBytes, [...unique.values()]);
  return {
    ref: { workspaceRoot: root, id: manifest.id, digest }, manifest, manifestBytes, agentsMdBytes,
    agentsMdText: agentsMdBytes.toString("utf8"), skillPaths: [...new Set(skillPaths)], skills, digest,
    skillFiles: [...unique.values()],
  };
}

export async function loadSnapshot(root: WorkspaceRoot, id: SpaceId, configDirName: string, expectedDigest?: Digest): Promise<Snapshot> {
  const parsedId = parseSpaceId(id);
  let snapshot: Snapshot;
  try {
    const space = await spaceRoot(root, parsedId, configDirName);
    snapshot = await readSnapshot(space, root);
  } catch (error) {
    if (error instanceof SpaceError) throw error;
    throw new SpaceError("space_unavailable", "SPACE is unavailable.");
  }
  if (expectedDigest && snapshot.digest !== expectedDigest) throw new SpaceError("snapshot_mismatch", "SPACE snapshot has changed; run /space retry.");
  return snapshot;
}

export async function readAgentsSource(path: string): Promise<Buffer> {
  let bytes: Buffer;
  try { bytes = await readRegular(path, AGENTS_LIMIT, "invalid_agents_md"); }
  catch (error) { if (isMissing(error)) throw new SpaceError("invalid_agents_md", "AGENTS.md does not exist."); throw error; }
  if (!bytes.length) throw new SpaceError("invalid_agents_md", "AGENTS.md must not be empty.");
  return bytes;
}

export async function scanCatalog(root: WorkspaceRoot, configDirName: string) {
  try {
    const catalog = await ensureCatalog(root, configDirName, false);
    const entries = await readdir(catalog, { withFileTypes: true });
    const result = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      let id: SpaceId;
      try { id = parseSpaceId(entry.name); } catch { continue; }
      try {
        const snapshot = await loadSnapshot(root, id, configDirName);
        result.push({ value: id, label: snapshot.manifest.name, description: snapshot.manifest.description });
      } catch { /* Invalid and incomplete directories are not catalog entries. */ }
    }
    result.sort((a, b) => a.value < b.value ? -1 : a.value > b.value ? 1 : 0);
    return { entries: result, diagnostic: null };
  } catch (error) {
    if (isMissing(error)) return { entries: [], diagnostic: null };
    return { entries: [], diagnostic: "completion_catalog_unavailable" as const };
  }
}

export type SkillSource = { name: string; description: string; sourcePath: string };

export async function discoverSkillSources(sources: readonly string[]): Promise<SkillSource[]> {
  const found = new Map<string, SkillSource>();
  for (const source of sources) {
    const stat = await lstat(source).catch(error => { if (isMissing(error)) return null; throw error; });
    if (!stat) throw new SpaceError("invalid_skill", "Skill source does not exist.");
    if (stat.isSymbolicLink()) throw new SpaceError("path_escape", "Source symbolic links are not allowed.");
    if (!stat.isDirectory()) throw new SpaceError("invalid_skill", "Skill source must be a directory.");
    const files = await walkFiles(source);
    const skillMds = files.filter(file => basename(file.path) === "SKILL.md");
    if (!skillMds.length) throw new SpaceError("invalid_skill", "Skill source contains no SKILL.md.");
    for (const file of skillMds) {
      const skill = parseSkill(file.bytes);
      if (found.has(skill.name)) throw new SpaceError("duplicate_skill_name", `Duplicate skill name: ${skill.name}.`);
      found.set(skill.name, { name: skill.name, description: skill.description, sourcePath: resolve(file.path, "..") });
    }
  }
  return [...found.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

async function copySource(source: string, destination: string): Promise<void> {
  const stat = await lstat(source);
  if (stat.isSymbolicLink()) throw new SpaceError("path_escape", "Source symbolic links are not allowed.");
  if (stat.isFile()) {
    if (stat.size > SKILL_LIMIT) throw new SpaceError("skill_too_large", "Source file exceeds 10 MiB.");
    if (stat.nlink !== 1) throw new SpaceError("special_file", "Hard-linked sources are not allowed.");
    const bytes = await readRegular(source, SKILL_LIMIT, "invalid_skill");
    await writeFile(destination, bytes, { mode: 0o600, flag: "wx" });
    return;
  }
  if (!stat.isDirectory()) throw new SpaceError("special_file", "Special source files are not allowed.");
  await mkdir(destination, { mode: 0o700 });
  for (const name of (await readdir(source)).sort()) await copySource(join(source, name), join(destination, name));
}

async function copySkills(sources: readonly string[], destination: string): Promise<void> {
  await mkdir(destination, { mode: 0o700 });
  for (const source of sources) {
    const stat = await lstat(source);
    if (stat.isSymbolicLink()) throw new SpaceError("path_escape", "Source symbolic links are not allowed.");
    if (!stat.isDirectory()) throw new SpaceError("invalid_skill", "Skill source must be a directory.");
    const direct = await lstat(join(source, "SKILL.md")).then(() => true, error => { if (isMissing(error)) return false; throw error; });
    if (direct) await copySource(source, join(destination, basename(source)));
    else {
      for (const name of (await readdir(source)).sort()) {
        const child = join(source, name);
        const stat = await lstat(child);
        if (stat.isSymbolicLink()) throw new SpaceError("path_escape", "Source symbolic links are not allowed.");
        if (stat.isDirectory()) await copySource(child, join(destination, name));
        else if (!stat.isFile()) throw new SpaceError("special_file", "Special source files are not allowed.");
      }
    }
  }
}

async function processAlive(pid: number): Promise<boolean> {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

async function acquireCreationLock(catalog: string, id: SpaceId): Promise<{ release(): Promise<void> }> {
  const lockDir = join(catalog, ".locks");
  await mkdir(lockDir, { recursive: true, mode: 0o700 });
  await directory(lockDir);
  const lockPath = join(lockDir, `${id}.create`);
  for (let attempt = 0; attempt < 3; attempt++) {
    const nonce = randomUUID();
    let handle;
    try { handle = await open(lockPath, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale = false;
      try {
        const bytes = await readRegular(lockPath, 4096, "invalid_manifest");
        const raw: unknown = JSON.parse(bytes.toString("utf8"));
        if (typeof raw === "object" && raw !== null && "pid" in raw && typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0) {
          stale = !await processAlive(raw.pid);
        } else stale = true;
      } catch { stale = true; }
      if (!stale) throw new SpaceError("creation_in_progress", "Another SPACE creation is in progress.");
      await unlink(lockPath).catch(error => { if (!isMissing(error)) throw error; });
      continue;
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, nonce }));
      await handle.sync();
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
      throw error;
    }
    return {
      release: async () => {
        try {
          const bytes = await readRegular(lockPath, 4096, "invalid_manifest");
          const raw: unknown = JSON.parse(bytes.toString("utf8"));
          if (typeof raw === "object" && raw !== null && "nonce" in raw && raw.nonce === nonce) await unlink(lockPath);
        } catch (error) { if (!isMissing(error)) throw error; }
      },
    };
  }
  throw new SpaceError("creation_in_progress", "Could not acquire the SPACE creation lock.");
}

async function installDefault(catalog: string, id: SpaceId | null, noReplace = false): Promise<boolean> {
  const pointer = join(catalog, "default.json");
  await recoverPointerHardlink(catalog, pointer);
  if (id === null) {
    let stat;
    try { stat = await lstat(pointer); }
    catch (error) { if (!isMissing(error)) throw error; }
    if (stat) {
      if (stat.isSymbolicLink()) throw new SpaceError("path_escape", "Symbolic links are not allowed.");
      if (!stat.isFile() || stat.nlink !== 1) throw new SpaceError("special_file", "Default pointer must be a regular file.");
    }
    try { await unlink(pointer); } catch (error) { if (!isMissing(error)) throw new SpaceError("pointer_write_failed", "Could not clear the default pointer."); }
    return true;
  }
  const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, defaultSpaceId: id }) + "\n");
  const temp = join(catalog, `.tmp-default-${randomUUID()}`);
  const handle = await open(temp, "wx", 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  try {
    try { await link(temp, pointer); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (noReplace) return false;
      const stat = await lstat(pointer);
      if (stat.isSymbolicLink()) throw new SpaceError("path_escape", "Symbolic links are not allowed.");
      if (!stat.isFile() || stat.nlink !== 1) throw new SpaceError("special_file", "Default pointer must be a regular file.");
      await rename(temp, pointer);
    }
  } finally { await unlink(temp).catch(() => {}); }
  return true;
}

async function recoverPointerHardlink(catalog: string, pointer: string): Promise<void> {
  let stat;
  try { stat = await lstat(pointer); }
  catch (error) { if (isMissing(error)) return; throw error; }
  if (stat.isSymbolicLink()) throw new SpaceError("path_escape", "Symbolic links are not allowed.");
  if (!stat.isFile()) throw new SpaceError("special_file", "Default pointer must be a regular file.");
  if (stat.nlink === 1) return;
  for (const name of await readdir(catalog)) {
    if (!name.startsWith(".tmp-default-")) continue;
    const candidate = join(catalog, name);
    const candidateStat = await lstat(candidate).catch(error => { if (isMissing(error)) return null; throw error; });
    if (candidateStat?.isFile() && candidateStat.dev === stat.dev && candidateStat.ino === stat.ino) await unlink(candidate);
  }
  if ((await lstat(pointer)).nlink !== 1) throw new SpaceError("special_file", "Default pointer must be a regular file.");
}

export async function writeDefault(root: WorkspaceRoot, configDirName: string, id: SpaceId | null): Promise<void> {
  try {
    const parsedId = id === null ? null : parseSpaceId(id);
    const catalog = await ensureCatalog(root, configDirName, true);
    if (parsedId) await loadSnapshot(root, parsedId, configDirName);
    await installDefault(catalog, parsedId);
  } catch (error) {
    if (error instanceof SpaceError) throw error;
    throw new SpaceError("pointer_write_failed", "Could not write the default pointer.");
  }
}

async function publishStaging(root: WorkspaceRoot, configDirName: string, staging: string, manifest: SpaceManifest): Promise<CreateSpaceResult> {
  const manifestPath = join(staging, "space.json");
  const handle = await open(manifestPath, "wx", 0o600);
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
  try { await handle.writeFile(manifestBytes); await handle.sync(); } finally { await handle.close(); }
  const stagedSnapshot = await readSnapshot(staging, root, manifest.id);
  const catalog = await ensureCatalog(root, configDirName, false);
  const finalPath = join(catalog, manifest.id);
  try {
    try { await lstat(finalPath); throw new SpaceError("space_exists", "A SPACE with this id already exists."); }
    catch (error) { if (!isMissing(error)) throw error; }
    await rename(staging, finalPath);
    let snapshot: Snapshot;
    try { snapshot = await loadSnapshot(root, manifest.id, configDirName); }
    catch { snapshot = relocateSnapshot(stagedSnapshot, staging, finalPath); }
    let defaultInstalled = false;
    let pointerAbsent = false;
    try { await lstat(join(catalog, "default.json")); }
    catch (error) {
      if (!isMissing(error)) return { snapshot, defaultInstalled: false, defaultError: "default_write_failed" };
      pointerAbsent = true;
    }
    if (pointerAbsent) {
      try { defaultInstalled = await installDefault(catalog, manifest.id, true); }
      catch { return { snapshot, defaultInstalled: false, defaultError: "default_write_failed" }; }
    }
    return { snapshot, defaultInstalled };
  } catch (error) {
    if (error instanceof SpaceError) {
      throw error;
    }
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new SpaceError("space_exists", "A SPACE with this id already exists.");
    throw new SpaceError("space_unavailable", "SPACE creation failed.");
  }
}

function relocateSnapshot(snapshot: Snapshot, from: string, to: string): Snapshot {
  const move = (path: string) => path === from || path.startsWith(`${from}${sep}`) ? `${to}${path.slice(from.length)}` : path;
  return {
    ...snapshot,
    skillPaths: snapshot.skillPaths.map(move),
    skills: snapshot.skills.map(skill => ({ ...skill, skillFilePath: move(skill.skillFilePath), baseDir: move(skill.baseDir) })),
  };
}

function validateCreateInput(input: CreateSpaceInput): SpaceId {
  const id = parseSpaceId(input.id);
  if (!input.name.trim() || input.name.length > 200 || input.description.length > 2000 || input.skillSources.length === 0) throw new SpaceError("invalid_manifest", "Name and at least one skill source are required.");
  if (input.agentsMd.length === 0 || input.agentsMd.length > AGENTS_LIMIT) throw new SpaceError("invalid_agents_md", "AGENTS.md must be 1 byte through 1 MiB.");
  return id;
}

export async function createSpace(root: WorkspaceRoot, configDirName: string, input: CreateSpaceInput): Promise<CreateSpaceResult> {
  const id = validateCreateInput(input);
  const catalog = await ensureCatalog(root, configDirName, true);
  const lock = await acquireCreationLock(catalog, id);
  let staging: string | null = null;
  try {
    staging = await mkdtemp(join(catalog, ".tmp-create-"));
    await writeFile(join(staging, "AGENTS.md"), input.agentsMd, { mode: 0o600, flag: "wx" });
    await copySkills(input.skillSources, join(staging, "skills"));
    return await publishStaging(root, configDirName, staging, { schemaVersion: 1, id, name: input.name, description: input.description, agentsMd: "AGENTS.md", skills: ["skills"] });
  } catch (error) {
    if (staging) await rm(staging, { recursive: true, force: true });
    if (error instanceof SpaceError) throw error;
    throw new SpaceError("space_unavailable", "SPACE creation failed.");
  } finally { await lock.release().catch(() => {}); }
}

export async function createProfileSpace(root: WorkspaceRoot, configDirName: string, input: CreateProfileInput): Promise<CreateSpaceResult> {
  const id = parseSpaceId(input.id);
  if (!input.name.trim() || input.name.length > 200 || input.description.length > 2000 || input.skills.length < 1 || input.skills.length > MAX_SKILLS) throw new SpaceError("invalid_manifest", "Profile input is invalid.");
  if (!input.agentsMd.length || input.agentsMd.length > AGENTS_LIMIT) throw new SpaceError("invalid_agents_md", "AGENTS.md must be 1 byte through 1 MiB.");
  const names = new Set<string>();
  for (const skill of input.skills) {
    if (!skill.instructions.trim() || !skill.description.trim() || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || skill.name.length > 64 || skill.description.length > 1024 || names.has(skill.name)) {
      throw new SpaceError(names.has(skill.name) ? "duplicate_skill_name" : "invalid_skill", "Skill input is invalid.");
    }
    names.add(skill.name);
  }
  const catalog = await ensureCatalog(root, configDirName, true);
  const lock = await acquireCreationLock(catalog, id);
  let staging: string | null = null;
  try {
    staging = await mkdtemp(join(catalog, ".tmp-profile-"));
    await writeFile(join(staging, "AGENTS.md"), input.agentsMd, { mode: 0o600, flag: "wx" });
    await mkdir(join(staging, "skills"), { mode: 0o700 });
    for (const skill of input.skills) {
      const dir = join(staging, "skills", skill.name);
      await mkdir(dir, { mode: 0o700 });
      const frontmatter = stringify({ name: skill.name, description: skill.description });
      await writeFile(join(dir, "SKILL.md"), `---\n${frontmatter}---\n\n${skill.instructions}\n`, { mode: 0o600, flag: "wx" });
    }
    return await publishStaging(root, configDirName, staging, { schemaVersion: 1, id, name: input.name, description: input.description, agentsMd: "AGENTS.md", skills: ["skills"] });
  } finally { if (staging) await rm(staging, { recursive: true, force: true }); await lock.release().catch(() => {}); }
}

export async function readDefault(root: WorkspaceRoot, configDirName: string): Promise<DefaultReadResult> {
  let catalog: string;
  try { catalog = await ensureCatalog(root, configDirName, false); }
  catch (error) { if (isMissing(error)) return { kind: "absent" }; throw error; }
  const pointerPath = join(catalog, "default.json");
  await recoverPointerHardlink(catalog, pointerPath);
  let bytes: Buffer;
  try { bytes = await readRegular(pointerPath, AGENTS_LIMIT, "invalid_manifest"); }
  catch (error) { if (isMissing(error)) return { kind: "absent" }; if (error instanceof SpaceError) return { kind: "invalid", code: "invalid_default" }; throw error; }
  let pointer: DefaultPointer;
  try {
    const raw: unknown = JSON.parse(bytes.toString("utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error();
    const value = raw as Record<string, unknown>;
    if (Object.keys(value).length !== 2 || value.schemaVersion !== 1 || typeof value.defaultSpaceId !== "string") throw new Error();
    pointer = { schemaVersion: 1, defaultSpaceId: parseSpaceId(value.defaultSpaceId) };
  } catch { return { kind: "invalid", code: "invalid_default" }; }
  try { return { kind: "valid", pointer, target: await loadSnapshot(root, pointer.defaultSpaceId, configDirName) }; }
  catch { return { kind: "unavailable", pointer, code: "default_unavailable" }; }
}
