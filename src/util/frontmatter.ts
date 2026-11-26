import YAML from "yaml";

/** A markdown file with YAML front matter, the format of PLAY.md, SKILL.md, GOAL.md, records and STATE.md. */
export interface FrontMatterDoc<T = Record<string, unknown>> {
  data: T;
  body: string;
}

const FENCE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export function parseFrontMatter<T = Record<string, unknown>>(text: string): FrontMatterDoc<T> {
  const m = FENCE.exec(text);
  if (!m) return { data: {} as T, body: text };
  const data = (YAML.parse(m[1]) ?? {}) as T;
  return { data, body: m[2] ?? "" };
}

export function stringifyFrontMatter(data: unknown, body = ""): string {
  const y = YAML.stringify(data, { lineWidth: 0 }).trimEnd();
  return `---\n${y}\n---\n${body ? (body.startsWith("\n") ? body : "\n" + body) : ""}`;
}
