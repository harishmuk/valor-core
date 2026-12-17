import { Guard, Play } from '../defs/schemas.js';
import { personMay, Workspace } from '../defs/loader.js';
import { STRICTNESS } from '../defs/starter.js';
import { CHECKS } from '../checks/index.js';
import { unfilled } from '../util/template.js';

export interface Diagnostic {
  severity: 'error' | 'warning';
  where: string;
  message: string;
}

export interface CompileResult {
  ok: boolean;
  errors: Diagnostic[];
  warnings: Diagnostic[];
}

const WAITS_ON_ACTOR = new Set(['agent_task', 'action', 'inbox']);

/** Guards that apply to an action kind. */
export function guardsFor(ws: Workspace, actionKind: string): Guard[] {
  return Object.values(ws.guards)
    .map((g) => g.def)
    .filter((g) => g.applies_to.actions.includes(actionKind) || g.applies_to.actions.includes('*'));
}

function stepRefs(play: Play): Set<string> {
  return new Set(play.steps.map((s) => s.id));
}

/** Step ids a value's templates read ({{steps.<id>...}}). */
function readsSteps(value: unknown): string[] {
  return [...JSON.stringify(value ?? null).matchAll(/\{\{\s*steps\.([\w-]+)/g)].map((m) => m[1]);
}

const DURATION = /^\d+(\.\d+)?\s*(ms|s|m|h|d)$/;

/**
 * Check a play before it can run or be merged: every step is one the core
 * offers, required fields are filled, every check is known and its sources
 * exist, every step that waits on an actor has chase and give-up timers, and
 * no guard blocks its go-ahead for every input.
 */
export function compilePlay(ws: Workspace, play: Play): Diagnostic[] {
  const out: Diagnostic[] = [];
  const err = (where: string, message: string) => out.push({ severity: 'error', where: `${play.id}${where ? `.${where}` : ''}`, message });
  const warn = (where: string, message: string) => out.push({ severity: 'warning', where: `${play.id}${where ? `.${where}` : ''}`, message });

  const seen = new Set<string>();
  for (const step of play.steps) {
    if (seen.has(step.id)) err(step.id, 'duplicate step id');
    const before = new Set(seen);
    seen.add(step.id);

    if (step.foreach) {
      const ref = step.foreach.split('.')[0];
      if (!before.has(ref)) err(step.id, `foreach refers to "${ref}", which is not an earlier step`);
    }
    for (const ref of readsSteps(step.when)) if (!before.has(ref)) err(step.id, `its condition reads "${ref}", which is not an earlier step`);
    if (WAITS_ON_ACTOR.has(step.kind)) {
      const w = step as { chase_after?: unknown; give_up_after?: unknown };
      if (w.chase_after === undefined) err(step.id, 'a step that waits on an actor needs chase_after');
      if (w.give_up_after === undefined) err(step.id, 'a step that waits on an actor needs give_up_after (the escalation timer)');
    }

    const checkSpecs = step.kind === 'agent_task' ? step.done_checks : step.kind === 'action' ? [step.verify] : [];
    if (step.kind === 'agent_task') {
      if (!step.done_checks.length) err(step.id, 'an agent task needs at least one done check');
      if (step.output.type === 'record' && !step.output.record_type) err(step.id, 'a record output needs record_type');
      if (step.skill && !ws.skills[step.skill]) err(step.id, `skill "${step.skill}" does not exist`);
      for (const c of step.context) if (!ws.sources[c.source]?.def.queries[c.query]) err(step.id, `context reads ${c.source}.${c.query}, which does not exist`);
    }
    for (const c of checkSpecs) {
      const def = CHECKS[c.check];
      if (!def) {
        err(step.id, `unknown check "${c.check}"`);
        continue;
      }
      if (def.needs === 'source') {
        const src = String(c.source ?? '');
        if (!ws.sources[src]) err(step.id, `check ${c.check} reads source "${src}", which does not exist`);
        else if (c.query && !ws.sources[src].def.queries[String(c.query)]) err(step.id, `source "${src}" has no query "${c.query}"`);
      }
      if (def.needs === 'model') warn(step.id, `check ${c.check} needs a model to run`);
    }
    if (step.kind === 'action') {
      if (step.verify.check !== 'sent_exactly' && step.verify.check !== 'read_back') err(step.id, `action verify must be an action check (sent_exactly or read_back), got ${step.verify.check}`);
      if (step.params_from && !before.has(step.params_from)) err(step.id, `params_from refers to "${step.params_from}", which is not an earlier step`);
      for (const g of guardsFor(ws, step.action)) {
        if (g.action === 'block' && g.when.length === 0) err(step.id, `guard "${g.id}" blocks every ${step.action}: this step can never get a go-ahead`);
      }
    }
    if ((step.kind === 'call_source' || step.kind === 'wait') && 'source' in step && step.source) {
      if (!ws.sources[step.source]) err(step.id, `source "${step.source}" does not exist`);
    }
    if (step.kind === 'compute' && !['select', 'count', 'merge', 'decide'].includes(step.fn)) err(step.id, `compute function "${step.fn}" is not in the core's step library`);
    if (step.kind === 'compute' && step.fn === 'decide') {
      const table = step.table ?? [];
      const facts = new Set(Object.keys(step.facts ?? {}));
      if (!table.length) err(step.id, 'decide needs a table');
      else if (!table.at(-1)!.default) warn(step.id, `no default row: a case no row covers goes to ${step.on_gap === 'person' ? 'a person' : 'an agent'} (on_gap)`);
      table.forEach((row, i) => {
        if (row.default && i !== table.length - 1) err(step.id, `row ${i + 1} is a default row before the end: the rows after it can never match`);
        if (!row.default && !Object.keys(row.when ?? {}).length) err(step.id, `row ${i + 1} has no conditions and is not the default row`);
        for (const k of Object.keys(row.when ?? {})) if (!facts.has(k)) err(step.id, `row ${i + 1} reads "${k}", which is not one of its facts`);
      });
      for (const ref of readsSteps(step.facts)) if (!before.has(ref)) err(step.id, `a fact reads "${ref}", which is not an earlier step`);
    }
    if (step.kind === 'wait' && step.for === 'time' && step.duration === undefined) err(step.id, 'a time wait needs a duration');
  }

  const ids = stepRefs(play);
  for (const o of play.outcomes) {
    if (!ids.has(o.after_step)) err(`outcome.${o.id}`, `after_step "${o.after_step}" is not a step`);
    if (typeof o.within === 'string' && !DURATION.test(o.within.trim()) && !/\{\{/.test(o.within)) err(`outcome.${o.id}`, `within "${o.within}" is neither a duration nor a value read from a step`);
    for (const ref of readsSteps(o.within)) if (!ids.has(ref)) err(`outcome.${o.id}`, `within reads "${ref}", which is not a step`);
    if (!ws.sources[o.source]) err(`outcome.${o.id}`, `source "${o.source}" does not exist`);
    else if (!ws.sources[o.source].def.queries[o.query]) err(`outcome.${o.id}`, `source "${o.source}" has no query "${o.query}"`);
  }

  for (const c of ws.evalCases[play.id] ?? []) {
    if (!ids.has(c.def.step)) err(`evals.${c.def.id}`, `eval case refers to step "${c.def.step}", which is not in the play`);
  }

  const actorSteps = play.steps.filter((s) => s.kind === 'agent_task' || s.kind === 'action');
  for (const s of actorSteps) {
    const handled = Object.values(ws.agents).some((a) => a.def.handles.includes(s.id) || a.def.handles.includes('*'));
    if (!handled) warn(s.id, 'no agent or service handles this step yet');
  }
  return out;
}

function guardLooser(newer: Guard, older: Guard): string | null {
  if (STRICTNESS[newer.action] < STRICTNESS[older.action]) return `action ${older.action} → ${newer.action}`;
  const dropped = older.applies_to.actions.filter((a) => !newer.applies_to.actions.includes(a) && !newer.applies_to.actions.includes('*'));
  if (dropped.length) return `no longer applies to ${dropped.join(', ')}`;
  if (newer.when.length > older.when.length) return 'adds conditions, so it applies less often';
  return null;
}

/** Compile everything in a workspace. */
export function compileWorkspace(ws: Workspace): CompileResult {
  const all: Diagnostic[] = ws.loadErrors.map((m) => ({ severity: 'error' as const, where: 'load', message: m }));

  for (const p of Object.values(ws.plays)) all.push(...compilePlay(ws, p.def));

  // Loosening a lower layer's guard needs the owner's approval.
  for (const [id, lower] of Object.entries(ws.replacedGuards)) {
    const current = ws.guards[id].def;
    for (const older of lower) {
      const why = guardLooser(current, older.def);
      if (!why) continue;
      const by = current.loosened_by;
      const ownerApproved = !!by && (personMay(ws.access, by, '*') || !!ws.access.people.find((p) => p.id === by)?.roles.includes('owner'));
      if (!ownerApproved) {
        all.push({ severity: 'error', where: `guard.${id}`, message: `loosens the ${older.layer} guard (${why}) without the owner's approval (loosened_by)` });
      }
    }
  }

  for (const g of Object.values(ws.goals)) {
    const d = g.def;
    if (d.template) {
      all.push({ severity: 'warning', where: `goal.${d.id}`, message: 'a goal template: copy it and fill the blanks to run it' });
      continue;
    }
    if (d.play && !ws.plays[d.play]) all.push({ severity: 'error', where: `goal.${d.id}`, message: `play "${d.play}" does not exist` });
    if (d.play && ws.plays[d.play]) {
      for (const [name, spec] of Object.entries(ws.plays[d.play].def.inputs)) {
        // A listener that starts this goal can fill an input from each item it finds.
        const fromListener = Object.values(ws.listeners).some((l) => l.def.start.goal === d.id && name in l.def.start.input_from_item);
        if (spec.required && d.input[name] === undefined && spec.default === undefined && !fromListener) all.push({ severity: 'error', where: `goal.${d.id}`, message: `missing required input "${name}"` });
      }
    }
    if (!d.play && !d.done_when.length) all.push({ severity: 'error', where: `goal.${d.id}`, message: 'a goal without a play needs done_when checks' });
    const blanks = unfilled(d.input);
    if (blanks.length) all.push({ severity: 'error', where: `goal.${d.id}`, message: `blanks not filled: ${blanks.join(', ')}` });
    if (d.owner && !ws.access.people.find((p) => p.id === d.owner)) all.push({ severity: 'error', where: `goal.${d.id}`, message: `owner "${d.owner}" is not a person in access.yaml` });
  }

  for (const l of Object.values(ws.listeners)) {
    const d = l.def;
    if (unfilled(d.start.goal).length) {
      all.push({ severity: 'warning', where: `listener.${d.id}`, message: 'blanks to fill before it can run' });
      continue;
    }
    if (!ws.goals[d.start.goal]) all.push({ severity: 'error', where: `listener.${d.id}`, message: `goal "${d.start.goal}" does not exist` });
    if (!ws.sources[d.source]?.def.queries[d.query]) all.push({ severity: 'error', where: `listener.${d.id}`, message: `source query ${d.source}.${d.query} does not exist` });
  }

  const errors = all.filter((d) => d.severity === 'error');
  return { ok: errors.length === 0, errors, warnings: all.filter((d) => d.severity === 'warning') };
}
