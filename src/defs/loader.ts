import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { Access, Agent, EvalCase, Goal, Guard, Listener, Play, Source, WorkspaceConfig } from './schemas.js';
import { STARTER_GUARDS } from './starter.js';

export interface Defined<T> {
  def: T;
  layer: string;
  path: string;
  body: string;
}

export interface SkillDef {
  id: string;
  name: string;
  description: string;
  body: string;
  layer: string;
  path: string;
}

export interface EvalCaseDef {
  def: EvalCase;
  reference: unknown; // never sent to an actor
  layer: string;
  path: string;
}

export interface LayerInfo {
  name: string;
  kind: 'core' | 'company' | 'customer';
  dir: string;
}

export interface Workspace {
  name: string;
  dir: string;
  layers: LayerInfo[];
  goals: Record<string, Defined<Goal>>;
  plays: Record<string, Defined<Play>>;
  skills: Record<string, SkillDef>;
  guards: Record<string, Defined<Guard>>;
  /** Guards replaced by a higher layer, keyed by id: what the lower layer said. */
  replacedGuards: Record<string, Defined<Guard>[]>;
  access: Access;
  agents: Record<string, Defined<Agent>>;
  sources: Record<string, Defined<Source>>;
  listeners: Record<string, Defined<Listener>>;
  evalCases: Record<string, EvalCaseDef[]>; // by play id
  context: { workspace: string[]; goals: Record<string, string>; people: Record<string, string> };
  loadErrors: string[];
}

export function splitFrontMatter(text: string): { data: unknown; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { data: {}, body: text };
  return { data: YAML.parse(m[1]) ?? {}, body: m[2] };
}

function dirs(path: string): string[] {
  if (!existsSync(path)) return [];
  return readdirSync(path).filter((n) => !n.startsWith('.') && statSync(join(path, n)).isDirectory()).sort();
}
function files(path: string, ext: string): string[] {
  if (!existsSync(path)) return [];
  return readdirSync(path).filter((n) => n.endsWith(ext)).sort();
}

/**
 * "Resource" is the current name for what older definitions call a "source": a definition may say
 * `resource:` wherever `source:` is meant, and a step may be `call_resource`. Both names load the same.
 */
export function resourceAliases(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(resourceAliases);
  if (!v || typeof v !== 'object') return v;
  const o: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) o[k === 'resource' && !('source' in v) ? 'source' : k] = resourceAliases(x);
  if (o.kind === 'call_resource') o.kind = 'call_source';
  return o;
}

function parse<T>(schema: z.ZodType<T>, data: unknown, path: string, errors: string[]): T | null {
  const r = schema.safeParse(resourceAliases(data));
  if (r.success) return r.data;
  errors.push(`${path}: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  return null;
}

function emptyWorkspace(name: string, dir: string): Workspace {
  return {
    name,
    dir,
    layers: [{ name: 'core', kind: 'core', dir: '' }],
    goals: {},
    plays: {},
    skills: {},
    guards: Object.fromEntries(STARTER_GUARDS.map((g) => [g.id, { def: g, layer: 'core', path: `core:guards/${g.id}`, body: '' }])),
    replacedGuards: {},
    access: { roles: {}, people: [] },
    agents: {},
    sources: {},
    listeners: {},
    evalCases: {},
    context: { workspace: [], goals: {}, people: {} },
    loadErrors: [],
  };
}

/** Read one layer's files on top of what lower layers already put in `ws`. */
function loadLayer(ws: Workspace, dir: string, name: string, kind: 'company' | 'customer'): void {
  const err = ws.loadErrors;
  ws.layers.push({ name, kind, dir });
  const put = <T>(map: Record<string, Defined<T>>, id: string, d: Defined<T>) => {
    map[id] = d;
  };

  for (const id of dirs(join(dir, 'goals'))) {
    const p = join(dir, 'goals', id, 'GOAL.md');
    if (existsSync(p)) {
      const { data, body } = splitFrontMatter(readFileSync(p, 'utf8'));
      const def = parse(Goal, data, p, err);
      if (def) put(ws.goals, def.id, { def, layer: name, path: p, body });
    }
    const c = join(dir, 'goals', id, 'CONTEXT.md');
    if (existsSync(c)) ws.context.goals[id] = readFileSync(c, 'utf8');
  }

  for (const id of dirs(join(dir, 'plays'))) {
    const p = join(dir, 'plays', id, 'PLAY.md');
    if (!existsSync(p)) continue;
    const { data, body } = splitFrontMatter(readFileSync(p, 'utf8'));
    const def = parse(Play, data, p, err);
    if (!def) continue;
    put(ws.plays, def.id, { def, layer: name, path: p, body });
    const evalDir = join(dir, 'plays', id, 'evals');
    const cases: EvalCaseDef[] = [];
    for (const c of dirs(evalDir)) {
      const cp = join(evalDir, c, 'case.yaml');
      const rp = join(evalDir, c, 'reference.yaml');
      if (!existsSync(cp)) continue;
      const cd = parse(EvalCase, { id: c, ...YAML.parse(readFileSync(cp, 'utf8')) }, cp, err);
      if (cd) cases.push({ def: cd, reference: existsSync(rp) ? YAML.parse(readFileSync(rp, 'utf8')) : null, layer: name, path: cp });
    }
    // Eval cases add up across layers; a higher layer's case with the same id replaces the lower one.
    const merged = new Map((ws.evalCases[def.id] ?? []).map((c) => [c.def.id, c]));
    for (const c of cases) merged.set(c.def.id, c);
    ws.evalCases[def.id] = [...merged.values()];
  }

  for (const id of dirs(join(dir, 'skills'))) {
    const p = join(dir, 'skills', id, 'SKILL.md');
    if (!existsSync(p)) continue;
    const { data, body } = splitFrontMatter(readFileSync(p, 'utf8'));
    const d = (data ?? {}) as { name?: string; description?: string };
    ws.skills[id] = { id, name: d.name ?? id, description: d.description ?? '', body, layer: name, path: p };
  }

  for (const f of files(join(dir, 'guards'), '.md')) {
    const p = join(dir, 'guards', f);
    const { data, body } = splitFrontMatter(readFileSync(p, 'utf8'));
    const def = parse(Guard, data, p, err);
    if (!def) continue;
    if (ws.guards[def.id]) (ws.replacedGuards[def.id] ??= []).push(ws.guards[def.id]);
    put(ws.guards, def.id, { def, layer: name, path: p, body });
  }

  const ap = join(dir, 'access.yaml');
  if (existsSync(ap)) {
    const a = parse(Access, YAML.parse(readFileSync(ap, 'utf8')) ?? {}, ap, err);
    if (a) {
      ws.access.roles = { ...ws.access.roles, ...a.roles };
      const people = new Map(ws.access.people.map((p) => [p.id, p]));
      for (const person of a.people) people.set(person.id, person);
      ws.access.people = [...people.values()];
    }
  }

  const yamlDir = <T>(sub: string, schema: z.ZodType<T>, map: Record<string, Defined<T>>) => {
    for (const f of files(join(dir, sub), '.yaml')) {
      const p = join(dir, sub, f);
      const def = parse(schema, YAML.parse(readFileSync(p, 'utf8')), p, err) as (T & { id: string }) | null;
      if (def) put(map, def.id, { def, layer: name, path: p, body: '' });
    }
  };
  yamlDir('agents', Agent, ws.agents);
  yamlDir('resources', Source, ws.sources);
  yamlDir('sources', Source, ws.sources); // the older folder name still loads
  yamlDir('listeners', Listener, ws.listeners);

  const cp = join(dir, 'CONTEXT.md');
  if (existsSync(cp)) ws.context.workspace.push(readFileSync(cp, 'utf8'));
  for (const id of dirs(join(dir, 'people'))) {
    const pc = join(dir, 'people', id, 'CONTEXT.md');
    if (existsSync(pc)) ws.context.people[id] = readFileSync(pc, 'utf8');
  }
}

/**
 * Load a workspace: the core's starter definitions, then each layer it extends
 * (in order), then its own files. A higher layer's file with the same id
 * replaces the lower one: that is its own copy.
 */
export function loadWorkspace(dir: string): Workspace {
  dir = resolve(dir);
  const cfgPath = join(dir, 'valor.yaml');
  if (!existsSync(cfgPath)) throw new Error(`No valor.yaml in ${dir}`);
  const cfg = WorkspaceConfig.parse(YAML.parse(readFileSync(cfgPath, 'utf8')));
  const ws = emptyWorkspace(cfg.workspace, dir);
  for (const base of cfg.extends) {
    const baseDir = resolve(dir, base.path);
    if (!existsSync(join(baseDir, 'valor.yaml'))) {
      ws.loadErrors.push(`${cfgPath}: layer ${base.name} not found at ${baseDir}`);
      continue;
    }
    const baseCfg = WorkspaceConfig.parse(YAML.parse(readFileSync(join(baseDir, 'valor.yaml'), 'utf8')));
    loadLayer(ws, baseDir, base.name, baseCfg.layer);
  }
  loadLayer(ws, dir, cfg.workspace, cfg.layer);
  return ws;
}

/** A play as the given layer alone defines it (used to compare a copy with its origin). */
export function loadPlayFromLayer(layerDir: string, playId: string): Defined<Play> | null {
  const p = join(layerDir, 'plays', playId, 'PLAY.md');
  if (!existsSync(p)) return null;
  const { data, body } = splitFrontMatter(readFileSync(p, 'utf8'));
  const r = Play.safeParse(data);
  return r.success ? { def: r.data, layer: layerDir, path: p, body } : null;
}

/** Whether a person holds a permission through their roles. */
export function personMay(access: Access, person: string, permission: string): boolean {
  const p = access.people.find((x) => x.id === person);
  if (!p) return false;
  return p.roles.some((r) => {
    const may = access.roles[r]?.may ?? [];
    return may.includes('*') || may.includes(permission) || (permission.startsWith('approve:') && may.includes('approve:*'));
  });
}
