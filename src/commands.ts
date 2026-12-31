import { SpaceError, asSpaceId, type CreateSpaceInput } from "./types";
import { parseSpaceId } from "./state";

export type CreateArgs =
  | { id: string; interactive: true }
  | { id: string; interactive: false; input: CreateSpaceInput & { agentsPath: string } };

export function parseCreateArgs(text: string): CreateArgs {
  const tokens = tokenize(text);
  if (!tokens[0]) throw new SpaceError("invalid_space_id", "A valid SPACE id is required.");
  parseSpaceId(tokens[0]);
  if (tokens.length === 1) return { id: tokens[0], interactive: true };
  const values = new Map<string, string[]>();
  for (let i = 1; i < tokens.length; i += 2) {
    const flag = tokens[i]!, value = tokens[i + 1];
    if (!["--agents", "--skills", "--name", "--description"].includes(flag) || value === undefined || value.startsWith("--")) {
      throw new SpaceError("invalid_arguments", "Invalid create arguments.");
    }
    if (flag !== "--skills" && values.has(flag)) throw new SpaceError("invalid_arguments", "Duplicate create flag.");
    const list = values.get(flag) ?? []; list.push(value); values.set(flag, list);
  }
  if (tokens.length % 2 === 0) throw new SpaceError("invalid_arguments", "Every flag requires a value.");
  const agents = values.get("--agents"), skills = values.get("--skills");
  if (!agents || agents.length !== 1 || !skills?.length) throw new SpaceError("invalid_arguments", "Explicit creation requires --agents and --skills.");
  return {
    id: tokens[0], interactive: false,
    input: {
      id: asSpaceId(tokens[0]), name: values.get("--name")?.[0] ?? tokens[0]!,
      description: values.get("--description")?.[0] ?? "", agentsMd: Buffer.alloc(0),
      agentsPath: agents[0]!, skillSources: skills,
    },
  };
}

export function tokenize(text: string): string[] {
  const result: string[] = [];
  let current = "", quote: "'" | '"' | null = null, escaped = false, started = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (escaped) { current += char; escaped = false; started = true; }
    else if (char === "\\" && quote !== "'") escaped = true;
    else if (quote) { if (char === quote) quote = null; else current += char; started = true; }
    else if (char === "'" || char === "\"") { quote = char; started = true; }
    else if (/\s/.test(char)) { if (started) { result.push(current); current = ""; started = false; } }
    else { current += char; started = true; }
  }
  if (quote || escaped) throw new SpaceError("invalid_arguments", "Unterminated quote or escape.");
  if (started) result.push(current);
  return result;
}
