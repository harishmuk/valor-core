import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import YAML from "yaml";
import type { z } from "zod";
import { parseFrontMatter } from "../util/frontmatter.js";
import {
  AgentDef,
  GoalFront,
  GrantDef,
  GuardFront,
  ResourceDef,
  ListenerDef,
  PlayFront,
  SkillFront,
  SourceDef,
  WorkspaceConfig,
  type GoalFront as GoalT,
  type GuardFront as GuardT,
  type PlayFront as PlayT,
} from "./schema.js";

export interface Layer {
  name: string;
  dir: string;
}
export interface Play {
  id: string;
  front: PlayT;
  body: string;
  /** folder holding PLAY.md, steps/, checks/, schemas/, evals/ of the layer that defined the play last */
  dir: string;
  /** every folder that contributed, lowest layer first; scripts resolve nearest first */
  dirs: string[];
  layer: string;
}
export interface Skill {
  name: string;
  description: string;
  body: string;
  dir: string;
  layer: string;
}
export interface Guard {
  id: string;
  front: GuardT;
  dir: string;
  layer: string;
}
export interface Goal {
  id: string;
  front: GoalT;
  body: string;
  context: string;
  dir: string;
}

export interface Workspace {
  root: string;
  config: WorkspaceConfig;
  layers: Layer[];
  plays: Map<string, Play>;
  skills: Map<string, Skill>;
  guards: Map<string, Guard>;
  goals: Map<string, Goal>;
  agents: Map<string, AgentDef>;
  sources: Map<string, SourceDef>;
  listeners: Map<string, ListenerDef>;
  resources: Map<string, ResourceDef>;
  grants: GrantDef[];
  globalContext: string;
}

export interface Issue {
  file: string;
  message: string;
}

export class WorkspaceError extends Error {
  constructor(public issues: Issue[]) {
    super(issues.map((i) => `${i.file}: ${i.message}`).join("\n"));
  }
}

const read = (p: string) => readFileSync(p, "utf8");
const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();
const subdirs = (p: string) => (isDir(p) ? readdirSync(p).filter((n) => isDir(join(p, n))).sort() : []);
const filesIn = (p: string, ext: string[]) =>
  isDir(p) ? readdirSync(p).filter((n) => ext.some((e) => n.endsWith(e))).sort().map((n) => join(p, n)) : [];

function parse<S extends z.ZodTypeAny>(schema: S, data: unknown, file: string, issues: Issue[]): z.infer<S> | undefined {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  for (const e of r.error.issues) issues.push({ file, message: `${e.path.join(".") || "(root)"}: ${e.message}` });
  return undefined;
}

/** Resolves the layer stack: each listed playbook's `extends` chain lowest first, then the workspace itself. */
export function resolveLayers(root: string, config: WorkspaceConfig, issues: Issue[]): Layer[] {
  const out: Layer[] = [];
  const seen = new Set<string>();
  const chain = (dir: string, depth: number): Layer[] => {
    if (depth > 32) {
      issues.push({ file: dir, message: "playbook extends chain is too deep or cyclic" });
      return [];
    }
    const file = join(dir, "playbook.yaml");
    if (!existsSync(file)) {
      issues.push({ file, message: "playbook.yaml not found" });
      return [];
    }
    const pb = (YAML.parse(read(file)) ?? {}) as { name?: string; extends?: string };
    const name = pb.name ?? relative(root, dir);
    const below = pb.extends ? chain(resolve(dir, pb.extends), depth + 1) : [];
    return [...below, { name, dir }];
  };
  for (const p of config.playbooks) {
    for (const l of chain(resolve(root, p), 0)) {
      if (!seen.has(l.dir)) {
        seen.add(l.dir);
        out.push(l);
      }
    }
  }
  out.push({ name: "workspace", dir: root });
  return out;
}

function mergeById<T extends { id?: string }>(lower: T[] = [], upper: T[] = []): T[] {
  const out = lower.map((x) => ({ ...x }));
  for (const u of upper) {
    const i = out.findIndex((x) => x.id !== undefined && x.id === u.id);
    if (i >= 0) out[i] = deepMerge(out[i], u) as T;
    else out.push(u);
  }
  return out;
}

export function deepMerge(lower: any, upper: any): any {
  if (Array.isArray(lower) && Array.isArray(upper)) {
    const keyed = [...lower, ...upper].every((x) => x && typeof x === "object" && "id" in x);
    return keyed ? mergeById(lower, upper) : upper;
  }
  if (lower && upper && typeof lower === "object" && typeof upper === "object" && !Array.isArray(lower) && !Array.isArray(upper)) {
    const out: Record<string, unknown> = { ...lower };
    for (const [k, v] of Object.entries(upper)) out[k] = k in lower ? deepMerge(lower[k], v) : v;
    return out;
  }
  return upper === undefined ? lower : upper;
}

export function loadWorkspace(rootIn: string, opts: { strict?: boolean } = {}): { ws: Workspace; issues: Issue[] } {
  const root = resolve(rootIn);
  const issues: Issue[] = [];
  const cfgFile = join(root, "valor.yaml");
  if (!existsSync(cfgFile)) throw new WorkspaceError([{ file: cfgFile, message: "not a VALOR workspace (valor.yaml missing)" }]);
  const raw = YAML.parse(read(cfgFile)) ?? {};
  // A deployment profile (VALOR_PROFILE=gcp reads valor.gcp.yaml) swaps adapters and the mailbox, and nothing else:
  // mode, owners, auth and playbooks stay in valor.yaml, so going live is one reviewed change in one place.
  const profile = process.env.VALOR_PROFILE;
  if (profile) {
    const pf = join(root, `valor.${profile}.yaml`);
    if (!existsSync(pf)) issues.push({ file: pf, message: `VALOR_PROFILE=${profile} but this file is missing` });
    else {
      const over = YAML.parse(read(pf)) ?? {};
      for (const k of Object.keys(over)) if (!["adapters", "mailbox"].includes(k)) issues.push({ file: pf, message: `a profile may only set adapters and mailbox, not ${k}` });
      if (over.adapters) raw.adapters = { ...(raw.adapters ?? {}), ...over.adapters };
      if (over.mailbox) raw.mailbox = over.mailbox;
    }
  }
  const config = parse(WorkspaceConfig, raw, cfgFile, issues);
  if (!config) throw new WorkspaceError(issues);
  const layers = resolveLayers(root, config, issues);

  const plays = new Map<string, Play>();
  const skills = new Map<string, Skill>();
  const guards = new Map<string, Guard>();

  for (const layer of layers) {
    for (const name of subdirs(join(layer.dir, "plays"))) {
      const dir = join(layer.dir, "plays", name);
      const file = join(dir, "PLAY.md");
      if (!existsSync(file)) continue;
      const { data, body } = parseFrontMatter(read(file));
      const lower = plays.get(String((data as any).id ?? name));
      let raw: unknown = data;
      let text = body;
      if ((data as any).override) {
        if (!lower) {
          issues.push({ file, message: `override of play "${(data as any).id}" but no lower layer defines it` });
          continue;
        }
        raw = deepMerge(lower.front, { ...(data as object), override: false });
        text = `${lower.body.trimEnd()}\n\n## Overrides from ${layer.name}\n\n${body.trim()}\n`;
      }
      const front = parse(PlayFront, raw, file, issues);
      if (!front) continue;
      validatePlaySteps(front, file, issues);
      plays.set(front.id, { id: front.id, front, body: text, dir, dirs: [...(lower && (data as any).override ? lower.dirs : []), dir], layer: layer.name });
    }
    for (const name of subdirs(join(layer.dir, "skills"))) {
      const dir = join(layer.dir, "skills", name);
      const file = join(dir, "SKILL.md");
      if (!existsSync(file)) continue;
      const { data, body } = parseFrontMatter(read(file));
      const front = parse(SkillFront, data, file, issues);
      if (front) skills.set(front.name, { name: front.name, description: front.description, body, dir, layer: layer.name });
    }
    for (const name of subdirs(join(layer.dir, "guards"))) {
      const dir = join(layer.dir, "guards", name);
      const file = join(dir, "GUARD.md");
      if (!existsSync(file)) continue;
      const front = parse(GuardFront, parseFrontMatter(read(file)).data, file, issues);
      if (!front) continue;
      if (!existsSync(join(dir, "guard.mjs"))) issues.push({ file, message: "guard.mjs is missing: a guard is a code check" });
      guards.set(front.id, { id: front.id, front, dir, layer: layer.name });
    }
  }

  // Workspace-only objects: the customer's own goals, agents, sources, listeners and grants.
  const goals = new Map<string, Goal>();
  for (const name of subdirs(join(root, "goals"))) {
    const dir = join(root, "goals", name);
    const file = join(dir, "GOAL.md");
    if (!existsSync(file)) continue;
    const { data, body } = parseFrontMatter(read(file));
    const front = parse(GoalFront, data, file, issues);
    if (!front) continue;
    if (!config.owners[front.owner]) issues.push({ file, message: `owner "${front.owner}" is not listed in valor.yaml owners` });
    const ctx = join(dir, "CONTEXT.md");
    goals.set(front.id, { id: front.id, front, body, context: existsSync(ctx) ? read(ctx) : "", dir });
  }
  const yamlDir = <S extends z.ZodTypeAny>(sub: string, schema: S) => {
    const m = new Map<string, z.infer<S>>();
    for (const f of filesIn(join(root, sub), [".yaml", ".yml"])) {
      const v = parse(schema, YAML.parse(read(f)), f, issues);
      if (v) m.set((v as any).id, v);
    }
    return m;
  };
  const agents = yamlDir("agents", AgentDef);
  const sources = yamlDir("sources", SourceDef);
  const listeners = yamlDir("listeners", ListenerDef);
  const resources = yamlDir("resources", ResourceDef);
  const grantsFile = join(root, "grants.yaml");
  const grants: GrantDef[] = [];
  if (existsSync(grantsFile)) {
    const raw = (YAML.parse(read(grantsFile)) ?? {}) as { grants?: unknown[] };
    for (const g of raw.grants ?? []) {
      const v = parse(GrantDef, g, grantsFile, issues);
      if (v) grants.push(v);
    }
  }
  const globalCtx = join(root, "CONTEXT.md");

  const ws: Workspace = {
    root,
    config,
    layers,
    plays,
    skills,
    guards,
    goals,
    agents,
    sources,
    listeners,
    resources,
    grants,
    globalContext: existsSync(globalCtx) ? read(globalCtx) : "",
  };
  crossCheck(ws, issues);
  if (opts.strict && issues.length) throw new WorkspaceError(issues);
  return { ws, issues };
}

function validatePlaySteps(front: PlayT, file: string, issues: Issue[]) {
  const ids = new Set<string>();
  for (const s of front.steps) {
    if (ids.has(s.id)) issues.push({ file, message: `duplicate step id "${s.id}"` });
    ids.add(s.id);
  }
  for (const s of front.steps) {
    for (const a of s.after ?? []) if (!ids.has(a)) issues.push({ file, message: `step "${s.id}" runs after unknown step "${a}"` });
    if (s.kind === "children" && s.on_child_failed && !ids.has(s.on_child_failed))
      issues.push({ file, message: `step "${s.id}" on_child_failed names unknown step "${s.on_child_failed}"` });
  }
  for (const sa of front.standing_approvals) {
    const st = front.steps.find((s) => s.id === sa.step);
    if (!st || st.kind !== "agent" || !st.approval) issues.push({ file, message: `standing approval "${sa.id}" must cover an agent step with an approval checkpoint` });
  }
}

function crossCheck(ws: Workspace, issues: Issue[]) {
  for (const p of ws.plays.values()) {
    const file = join(p.dir, "PLAY.md");
    for (const s of p.front.steps) {
      if (s.kind === "agent") for (const sk of s.skills) if (!ws.skills.has(sk)) issues.push({ file, message: `step "${s.id}" uses unknown skill "${sk}"` });
      if (s.kind === "children" && !ws.plays.has(s.play)) issues.push({ file, message: `step "${s.id}" starts unknown play "${s.play}"` });
    }
    for (const g of p.front.guards) if (!ws.guards.has(g)) issues.push({ file, message: `unknown guard "${g}"` });
    for (const src of p.front.scope.sources) if (!ws.sources.has(src)) issues.push({ file, message: `scope names unknown source "${src}"` });
  }
  for (const g of ws.goals.values())
    for (const p of g.front.plays) if (!ws.plays.has(p)) issues.push({ file: join(g.dir, "GOAL.md"), message: `goal allows unknown play "${p}"` });
  for (const g of ws.grants)
    if (g.resource.startsWith("resource:")) {
      const [id, action] = g.resource.slice(9).split("#");
      const r = ws.resources.get(id);
      if (!r) issues.push({ file: "grants.yaml", message: `grant ${g.id} names unknown resource "${id}"` });
      else if (action && !r.actions[action]) issues.push({ file: "grants.yaml", message: `grant ${g.id} names unknown action "${action}" on ${id}` });
    }
  for (const p of ws.plays.values())
    for (const st of p.front.steps) {
      const a = st.kind === "agent" ? st.approval?.act : undefined;
      if (!a || a.resource.includes("{{")) continue;
      const r = ws.resources.get(a.resource);
      if (!r) issues.push({ file: join(p.dir, "PLAY.md"), message: `step ${st.id} acts through unknown resource "${a.resource}"` });
      else if (!r.actions[a.action]) issues.push({ file: join(p.dir, "PLAY.md"), message: `step ${st.id}: resource ${a.resource} has no action ${a.action}` });
    }
  for (const l of ws.listeners.values()) {
    if (l.action.kind === "start_play") {
      if (!ws.plays.has(l.action.play)) issues.push({ file: `listeners/${l.id}.yaml`, message: `unknown play "${l.action.play}"` });
      if (l.action.goal && !ws.goals.has(l.action.goal)) issues.push({ file: `listeners/${l.id}.yaml`, message: `unknown goal "${l.action.goal}"` });
      if (!l.action.goal && !l.action.follows) issues.push({ file: `listeners/${l.id}.yaml`, message: "start_play needs a goal, or follows to join the work the event follows up" });
      if (l.action.follows && !ws.plays.has(l.action.follows.play)) issues.push({ file: `listeners/${l.id}.yaml`, message: `follows unknown play "${l.action.follows.play}"` });
    }
  }
}

/** Finds a script for a play, nearest layer first, so an override can swap one file. */
export function playFile(play: Play, rel: string): string {
  for (let i = play.dirs.length - 1; i >= 0; i--) {
    const p = join(play.dirs[i], rel);
    if (existsSync(p)) return p;
  }
  return join(play.dir, rel);
}

export { dirname };
