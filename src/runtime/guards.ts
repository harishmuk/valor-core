import { Guard } from '../defs/schemas.js';
import { Workspace } from '../defs/loader.js';
import { guardsFor } from '../compiler/compile.js';
import { STRICTNESS } from '../defs/starter.js';
import { getPath } from '../util/template.js';

export interface GuardDecision {
  action: 'allow' | 'pause' | 'require_approval' | 'block';
  guard?: Guard;
  tripped: Guard[];
}

function holds(cond: Guard['when'][number], params: Record<string, unknown>): boolean {
  const v = getPath(params, cond.param);
  const s = String(v ?? '').toLowerCase();
  const target = cond.value;
  switch (cond.op) {
    case 'equals':
      return s === String(target).toLowerCase();
    case 'not_equals':
      return s !== String(target).toLowerCase();
    case 'in':
      return Array.isArray(target) && target.map((x) => String(x).toLowerCase()).includes(s);
    case 'not_in':
      return Array.isArray(target) && !target.map((x) => String(x).toLowerCase()).includes(s);
    case 'ends_with':
      return s.endsWith(String(target).toLowerCase());
    case 'not_ends_with':
      return !s.endsWith(String(target).toLowerCase());
    case 'gt':
      return Number(v) > Number(target);
    case 'lt':
      return Number(v) < Number(target);
  }
}

/** Every go-ahead passes the guards just before it is sent. The strictest tripped guard decides. */
export function evaluateGuards(ws: Workspace, actionKind: string, params: Record<string, unknown>): GuardDecision {
  const tripped = guardsFor(ws, actionKind).filter((g) => g.when.every((c) => holds(c, params)));
  if (!tripped.length) return { action: 'allow', tripped };
  const strictest = tripped.reduce((a, b) => (STRICTNESS[b.action] > STRICTNESS[a.action] ? b : a));
  return { action: strictest.action, guard: strictest, tripped };
}
