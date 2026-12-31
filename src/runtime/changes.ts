import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { summaryBlock } from '../defs/summary.js';
import { Play } from '../defs/schemas.js';
import { splitFrontMatter } from '../defs/loader.js';
import { compilePlay, Diagnostic } from '../compiler/compile.js';
import { Engine } from './engine.js';
import { playAtVersion, readPlayText } from '../defs/history.js';
import { meanScore, replay, ReplayReport, runEvals, EvalResult } from './evals.js';
import { newId, stableJson } from '../util/ids.js';
import { loadWorkspace } from '../defs/loader.js';

/**
 * Changes to definitions. Every change, local or from the company, is
 * compiled, scored on the play's eval cases, replayed on history, and approved
 * by a person before it goes live. Copy and own: a layer copies a play and
 * changes whatever it needs; its version is its own.
 */

export interface PathChange {
  path: string;
  from: unknown;
  to: unknown;
  local?: unknown; // what this layer's copy has there now, when it differs from the base
  conflict: boolean;
}

export interface Proposal {
  id: string;
  /** The play it changes ('' for a change to a skill). */
  play: string;
  /** A change to a skill's text: the skill, its new name and description when it is new. */
  skill?: { id: string; name: string; description: string };
  source: 'local' | 'company' | 'learn' | 'new' | 'skill';
  title: string;
  /** For a new play saved from a goal's runs: the goal that should use it. */
  goal?: string;
  /** Corrections (ledger seq) this proposal came from. */
  corrections?: number[];
  createdAt: string;
  baseVersion: number;
  body: string;
  company?: { layer: string; fromVersion: number; toVersion: number; changes: PathChange[]; selected: string[] };
  reason?: string;
  checks?: { compile: Diagnostic[]; evals: EvalResult[]; current: EvalResult[]; replay: ReplayReport; at: string };
  status: 'open' | 'approved' | 'rejected' | 'withdrawn';
  decidedBy?: string;
}

// ---- play <-> paths --------------------------------------------------------

const META = new Set(['id', 'version', 'origin', 'left_out']);

/** Flatten a play to path → value, keying steps and outcomes by id so a reorder is not a change. */
export function flatten(play: Play): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const p = play as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(p)) {
    if (META.has(k)) continue;
    if ((k === 'steps' || k === 'outcomes') && Array.isArray(v)) {
      out[`${k}.@order`] = v.map((x: { id: string }) => x.id);
      for (const el of v as Record<string, unknown>[]) for (const [f, fv] of Object.entries(el)) if (f !== 'id') out[`${k}.${el.id}.${f}`] = fv;
    } else if (k === 'inputs' && v && typeof v === 'object') {
      for (const [n, spec] of Object.entries(v)) out[`inputs.${n}`] = spec;
    } else out[k] = v;
  }
  return out;
}

export function setPath(play: Play, path: string, value: unknown): Play {
  const p = structuredClone(play) as unknown as Record<string, unknown>;
  const parts = path.split('.');
  if (parts[0] === 'steps' || parts[0] === 'outcomes') {
    const list = (p[parts[0]] as Record<string, unknown>[]) ?? [];
    if (parts[1] === '@order') {
      const byId = new Map(list.map((x) => [x.id as string, x]));
      p[parts[0]] = (value as string[]).map((id) => byId.get(id) ?? { id });
    } else {
      let el = list.find((x) => x.id === parts[1]);
      if (!el) {
        el = { id: parts[1] };
        list.push(el);
        p[parts[0]] = list;
      }
      if (value === undefined) delete el[parts[2]];
      else el[parts[2]] = value;
    }
  } else if (parts[0] === 'inputs') {
    const inputs = ((p.inputs as Record<string, unknown>) ??= {});
    if (value === undefined) delete inputs[parts[1]];
    else inputs[parts[1]] = value;
  } else if (value === undefined) delete p[parts[0]];
  else p[parts[0]] = value;
  return p as unknown as Play;
}

export function diff(a: Play, b: Play): { path: string; from: unknown; to: unknown }[] {
  const fa = flatten(a);
  const fb = flatten(b);
  const keys = [...new Set([...Object.keys(fa), ...Object.keys(fb)])].sort();
  return keys.filter((k) => stableJson(fa[k]) !== stableJson(fb[k])).map((k) => ({ path: k, from: fa[k], to: fb[k] }));
}

/** A play's file: its plain-words block, the definition VALOR runs, then the notes for people. */
export function playFile(play: Play, body: string): string {
  return `---\n${summaryBlock(play)}${YAML.stringify(play, { lineWidth: 0 })}---\n${body.startsWith('\n') ? body.slice(1) : body}`;
}

/** A company play as it was at a given version, from the company repo's git history. */
export const companyPlayAt = playAtVersion;

export function commit(dir: string, files: string[], message: string): void {
  if (!existsSync(join(dir, '.git'))) return;
  try {
    execFileSync('git', ['-C', dir, 'add', '-A', '--', ...files]);
    execFileSync('git', ['-C', dir, '-c', 'user.name=VALOR', '-c', 'user.email=valor@localhost', 'commit', '-q', '-m', message, '--', ...files]);
  } catch {
    // nothing to commit
  }
}

export class Changes {
  constructor(private readonly engine: Engine) {}

  private get dir(): string {
    return join(this.engine.ws.dir, 'proposals');
  }
  private file(id: string): string {
    return join(this.dir, id, 'proposal.yaml');
  }

  list(): Proposal[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((d) => existsSync(this.file(d)))
      .map((d) => this.get(d))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): Proposal {
    return YAML.parse(readFileSync(this.file(id), 'utf8')) as Proposal;
  }

  candidate(id: string): Play {
    return readPlayText(readFileSync(join(this.dir, id, 'PLAY.md'), 'utf8')).play;
  }

  private save(p: Proposal, candidate?: Play): void {
    mkdirSync(join(this.dir, p.id), { recursive: true });
    writeFileSync(this.file(p.id), YAML.stringify(p, { lineWidth: 0 }));
    if (candidate) writeFileSync(join(this.dir, p.id, 'PLAY.md'), playFile(candidate, p.body));
    commit(this.engine.ws.dir, [join(this.dir, p.id)], `Proposal ${p.id}: ${p.title}`);
  }

  /** Copy a company play into this workspace so it can be changed. The copy is this layer's own. */
  copyPlay(playId: string): string {
    const d = this.engine.ws.plays[playId];
    if (!d) throw new Error(`No play ${playId}`);
    if (d.layer === this.engine.ws.name) throw new Error(`${playId} is already this workspace's own`);
    const copy: Play = { ...d.def, origin: { layer: d.layer, play: d.def.id, version: d.def.version } };
    const out = join(this.engine.ws.dir, 'plays', playId, 'PLAY.md');
    mkdirSync(join(this.engine.ws.dir, 'plays', playId), { recursive: true });
    writeFileSync(out, playFile(copy, d.body));
    commit(this.engine.ws.dir, [out], `Copy ${playId} v${d.def.version} from ${d.layer}`);
    this.engine.reloadDefinitions();
    return out;
  }

  /** Propose a new version of a play (a local edit, or one Learn drafted). */
  propose(source: 'local' | 'learn', candidate: Play, title: string, reason?: string, corrections?: number[]): Proposal {
    const current = this.engine.ws.plays[candidate.id];
    if (!current) throw new Error(`No play ${candidate.id}`);
    const next: Play = { ...candidate, version: current.def.version + 1 };
    const p: Proposal = { id: newId('chg'), play: candidate.id, source, title, createdAt: this.engine.ledger.clock.now().toISOString(), baseVersion: current.def.version, body: current.body, reason, corrections, status: 'open' };
    this.save(p, next);
    return p;
  }

  /** Propose saving a new play in this layer (for example, the approach a goal's runs settled on). */
  proposeNew(play: Play, title: string, reason: string, goal?: string): Proposal {
    const p: Proposal = { id: newId('chg'), play: play.id, source: 'new', title, goal, createdAt: this.engine.ledger.clock.now().toISOString(), baseVersion: 0, body: `${reason}\n`, reason, status: 'open' };
    this.save(p, play);
    return p;
  }

  /**
   * Propose new text for a skill (or a new skill) a goal's agents use, drafted from
   * a person's corrections. It goes to the owner with the corrections it came from;
   * approved, it is written into this layer (copy and own) and added to the goal's skills.
   */
  proposeSkill(skill: { id: string; name: string; description: string }, body: string, title: string, reason: string, goal: string, corrections: number[]): Proposal {
    const p: Proposal = { id: newId('chg'), play: '', skill, source: 'skill', title, goal, createdAt: this.engine.ledger.clock.now().toISOString(), baseVersion: 0, body, reason, corrections, status: 'open' };
    this.save(p);
    writeFileSync(join(this.dir, p.id, 'SKILL.md'), body);
    commit(this.engine.ws.dir, [join(this.dir, p.id)], `Proposal ${p.id}: ${p.title}`);
    return p;
  }

  /** Learn withdraws a proposal that did not test better; it never reaches the owner. */
  withdraw(id: string, reason: string): Proposal {
    const p = this.get(id);
    p.status = 'withdrawn';
    p.reason = `${p.reason ? `${p.reason}. ` : ''}Withdrawn: ${reason}`;
    this.save(p);
    return p;
  }

  /** Is there a newer company version than the one this copy came from? */
  companyUpdate(playId: string): { layer: string; fromVersion: number; toVersion: number; changes: PathChange[] } | null {
    const mine = this.engine.ws.plays[playId];
    const origin = mine?.def.origin;
    if (!mine || !origin) return null;
    const layer = this.engine.ws.layers.find((l) => l.name === origin.layer);
    if (!layer) return null;
    const theirsNow = loadWorkspace(layer.dir).plays[playId]?.def;
    if (!theirsNow || theirsNow.version <= origin.version) return null;
    const base = companyPlayAt(layer.dir, playId, origin.version);
    if (!base) return null;
    const fbase = flatten(base);
    const fmine = flatten(mine.def);
    const changes = diff(base, theirsNow).map((c) => {
      const changedLocally = stableJson(fmine[c.path]) !== stableJson(fbase[c.path]);
      return { ...c, local: changedLocally ? fmine[c.path] : undefined, conflict: changedLocally && stableJson(fmine[c.path]) !== stableJson(c.to) };
    });
    return { layer: origin.layer, fromVersion: origin.version, toVersion: theirsNow.version, changes };
  }

  /** Turn a company update into a proposal. Changes that do not clash with this layer's own edits start selected. */
  proposeCompanyUpdate(playId: string, selected?: string[]): Proposal {
    const up = this.companyUpdate(playId);
    if (!up) throw new Error(`No company update for ${playId}`);
    const mine = this.engine.ws.plays[playId];
    const sel = selected ?? up.changes.filter((c) => !c.conflict).map((c) => c.path);
    const p: Proposal = {
      id: newId('chg'),
      play: playId,
      source: 'company',
      title: `${up.layer} ${playId} v${up.toVersion}`,
      createdAt: this.engine.ledger.clock.now().toISOString(),
      baseVersion: mine.def.version,
      body: mine.body,
      company: { ...up, selected: sel },
      status: 'open',
    };
    this.save(p, this.build(mine.def, up, sel));
    return p;
  }

  private build(mine: Play, up: { layer: string; toVersion: number; changes: PathChange[] }, selected: string[]): Play {
    let next = structuredClone(mine);
    for (const c of up.changes) if (selected.includes(c.path)) next = setPath(next, c.path, c.to);
    return {
      ...next,
      version: mine.version + 1,
      origin: { layer: up.layer, play: mine.id, version: up.toVersion },
      left_out: up.changes.filter((c) => !selected.includes(c.path)).map((c) => c.path),
    };
  }

  /** Change which company changes to bring in. Clears earlier checks: they no longer apply. */
  select(id: string, selected: string[]): Proposal {
    const p = this.get(id);
    if (p.source !== 'company' || !p.company || p.status !== 'open') throw new Error('Only an open company update has changes to select');
    p.company.selected = selected;
    p.checks = undefined;
    this.save(p, this.build(this.engine.ws.plays[p.play].def, p.company, selected));
    return p;
  }

  /** Compile, score on the eval cases (against the current version), and replay on history. */
  async check(id: string, opts: { actor?: string } = {}): Promise<Proposal> {
    const p = this.get(id);
    const cand = this.candidate(id);
    const compile = compilePlay(this.engine.ws, cand);
    const current = this.engine.ws.plays[p.play]?.def;
    const evals = compile.some((d) => d.severity === 'error') ? [] : await runEvals(this.engine, cand, { label: `proposal:${id}`, actor: opts.actor });
    const currentEvals = current ? await runEvals(this.engine, current, { label: `v${current.version}`, actor: opts.actor }) : [];
    p.checks = { compile, evals, current: currentEvals, replay: await replay(this.engine, cand), at: this.engine.ledger.clock.now().toISOString() };
    this.save(p);
    return p;
  }

  /** Why a proposal cannot be approved yet, or null. */
  blockers(p: Proposal): string | null {
    if (p.status !== 'open') return `already ${p.status}`;
    // A skill's text has no compiler: the owner reads it against the corrections it came from.
    if (p.source === 'skill') return null;
    if (!p.checks) return 'it must be compiled, scored on its eval cases and replayed on history first';
    if (p.checks.compile.some((d) => d.severity === 'error')) return 'it does not compile';
    if (p.source === 'new') return p.checks.replay.newlyFailing.length ? 'replay found results this play would now fail' : null;
    const cand = meanScore(p.checks.evals);
    const cur = meanScore(p.checks.current);
    if (p.source === 'learn' ? !(cand > cur) : cand < cur) return `it scores ${cand.toFixed(2)} on the eval cases against ${cur.toFixed(2)} for the current version`;
    return null;
  }

  /** A person approves: the new version goes live, and the decision is in the ledger. */
  async approve(person: string, id: string, note?: string): Promise<Proposal> {
    const p = this.get(id);
    const why = this.blockers(p);
    if (why) throw new Error(`Cannot approve: ${why}`);
    if (p.source === 'skill' && p.skill) return this.approveSkill(person, p, note);
    await this.engine.append({
      type: 'approval.given',
      subject: `play:${p.play}`,
      writer: `person:${person}`,
      body: { target: p.source === 'learn' || p.source === 'new' ? 'proposed_change' : 'definition_change', change: id, decision: 'approve', note },
    });
    const out = join(this.engine.ws.dir, 'plays', p.play, 'PLAY.md');
    mkdirSync(join(this.engine.ws.dir, 'plays', p.play), { recursive: true });
    writeFileSync(out, readFileSync(join(this.dir, id, 'PLAY.md'), 'utf8'));
    p.status = 'approved';
    p.decidedBy = person;
    this.save(p);
    const files = [out];
    if (p.source === 'new' && p.goal && this.engine.ws.goals[p.goal]) {
      // The goal gains a saved play; its planner picks it for the requests it applies to.
      const gp = this.engine.ws.goals[p.goal].path;
      const { data, body } = splitFrontMatter(readFileSync(gp, 'utf8'));
      const d = data as { plays?: string[] };
      writeFileSync(gp, `---\n${YAML.stringify({ ...d, plays: [...new Set([...(d.plays ?? []), p.play])] }, { lineWidth: 0 })}---\n${body}`);
      files.push(gp);
    }
    commit(this.engine.ws.dir, files, `${p.play} v${this.candidate(id).version}: ${p.title} (approved by ${person})`);
    this.engine.reloadDefinitions();
    return p;
  }

  private async approveSkill(person: string, p: Proposal, note?: string): Promise<Proposal> {
    const sk = p.skill!;
    await this.engine.append({ type: 'approval.given', subject: `skill:${sk.id}`, writer: `person:${person}`, body: { target: 'proposed_change', change: p.id, decision: 'approve', note } });
    const current = this.engine.ws.skills[sk.id];
    const out = join(this.engine.ws.dir, 'skills', sk.id, 'SKILL.md');
    mkdirSync(join(this.engine.ws.dir, 'skills', sk.id), { recursive: true });
    const front = { name: current?.name ?? sk.name, description: current?.description ?? sk.description };
    writeFileSync(out, `---\n${YAML.stringify(front, { lineWidth: 0 })}---\n${readFileSync(join(this.dir, p.id, 'SKILL.md'), 'utf8').trim()}\n`);
    const files = [out];
    const goal = p.goal ? this.engine.ws.goals[p.goal] : undefined;
    if (goal && !goal.def.skills.includes(sk.id)) {
      // Copy and own: a goal from a lower layer is copied into this one before it changes.
      const own = goal.path.startsWith(this.engine.ws.dir) ? goal.path : join(this.engine.ws.dir, 'goals', goal.def.id, 'GOAL.md');
      const { data, body } = splitFrontMatter(readFileSync(goal.path, 'utf8'));
      const d = data as { skills?: string[] };
      mkdirSync(join(own, '..'), { recursive: true });
      writeFileSync(own, `---\n${YAML.stringify({ ...d, skills: [...(d.skills ?? []), sk.id] }, { lineWidth: 0 })}---\n${body}`);
      files.push(own);
    }
    p.status = 'approved';
    p.decidedBy = person;
    this.save(p);
    commit(this.engine.ws.dir, files, `Skill ${sk.id}: ${p.title} (approved by ${person})`);
    this.engine.reloadDefinitions();
    return p;
  }

  async reject(person: string, id: string, note?: string): Promise<Proposal> {
    const p = this.get(id);
    await this.engine.append({
      type: 'approval.given',
      subject: p.skill ? `skill:${p.skill.id}` : `play:${p.play}`,
      writer: `person:${person}`,
      body: { target: p.source === 'learn' ? 'proposed_change' : 'definition_change', change: id, decision: 'reject', note },
    });
    p.status = 'rejected';
    p.decidedBy = person;
    this.save(p);
    return p;
  }
}
