import { Compare, Condition, DecisionRow } from '../defs/schemas.js';
import { getPath, render } from '../util/template.js';

/**
 * Step conditions and decision tables. Both compare values the same way, so a
 * table a person reads and a condition on a step mean the same thing.
 */
function norm(v: unknown): string {
  return String(v ?? '').trim().toLowerCase();
}

function num(v: unknown): number | null {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v))) return Number(v);
  return null;
}

/** Does a value meet a comparison? A plain value means "equals" (case and spacing ignored). */
export function compare(value: unknown, spec: Compare): boolean {
  if (spec === null || typeof spec !== 'object') return norm(value) === norm(spec);
  const s = spec as Exclude<Compare, string | number | boolean | null>;
  const missing = value === undefined || value === null || value === '';
  if (s.exists !== undefined && s.exists === missing) return false;
  if (s.equals !== undefined && norm(value) !== norm(s.equals)) return false;
  if (s.not_equals !== undefined && norm(value) === norm(s.not_equals)) return false;
  if (s.in && !s.in.map(norm).includes(norm(value))) return false;
  if (s.not_in && s.not_in.map(norm).includes(norm(value))) return false;
  const n = num(value);
  for (const [op, bound] of [['gt', s.gt], ['gte', s.gte], ['lt', s.lt], ['lte', s.lte]] as const) {
    if (bound === undefined) continue;
    if (n === null) return false;
    if (op === 'gt' && !(n > bound)) return false;
    if (op === 'gte' && !(n >= bound)) return false;
    if (op === 'lt' && !(n < bound)) return false;
    if (op === 'lte' && !(n <= bound)) return false;
  }
  return true;
}

/** A step's conditions, filled from the run's context. All must hold. */
export function conditionsHold(when: Condition | Condition[] | undefined, ctx: Record<string, unknown>): { pass: boolean; reason: string } {
  if (!when) return { pass: true, reason: '' };
  for (const c of Array.isArray(when) ? when : [when]) {
    const v = render(c.value, ctx);
    if (!compare(v, c.is)) return { pass: false, reason: `${typeof c.value === 'string' ? c.value.replace(/[{}]/g, '') : 'value'} is ${JSON.stringify(v ?? null)}, not ${JSON.stringify(c.is)}` };
  }
  return { pass: true, reason: '' };
}

/** Work out each fact: a value, or a summary of a list (largest, smallest, how many, whether any matches). */
export function evalFacts(facts: Record<string, unknown>, ctx: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, f] of Object.entries(facts)) {
    const isSummary = f && typeof f === 'object' && !Array.isArray(f) && 'from' in (f as object);
    if (!isSummary) {
      out[name] = render(f, ctx);
      continue;
    }
    const spec = f as { from: unknown; max?: string; min?: string; count?: true; any?: Record<string, Compare> };
    const listRaw = render(spec.from, ctx);
    const list = Array.isArray(listRaw) ? listRaw : [];
    if (spec.count) out[name] = list.length;
    else if (spec.any) out[name] = list.some((el) => Object.entries(spec.any!).every(([k, c]) => compare(getPath(el, k), c)));
    else {
      const field = (spec.max ?? spec.min)!;
      const nums = list.map((el) => num(getPath(el, field))).filter((x): x is number => x !== null);
      out[name] = nums.length ? (spec.max ? Math.max(...nums) : Math.min(...nums)) : null;
    }
  }
  return out;
}

/** Read a decision table: the first row whose conditions all hold wins. A table with no default row can leave a case uncovered: that is a gap (see findRow). */
export function decide(table: DecisionRow[], facts: Record<string, unknown>): { row: number; result: Record<string, unknown>; facts: Record<string, unknown> } {
  for (const [i, row] of table.entries()) {
    if (row.default || Object.entries(row.when ?? {}).every(([k, c]) => compare(facts[k], c))) {
      return { row: i + 1, result: render(row.result, { facts, ...facts }) as Record<string, unknown>, facts };
    }
  }
  throw new Error('no row matched and the table has no default row');
}

/** The matching row, or null when no row covers this case (a gap, for an agent or a person to decide). */
export function findRow(table: DecisionRow[], facts: Record<string, unknown>): ReturnType<typeof decide> | null {
  return table.some((row) => row.default || Object.entries(row.when ?? {}).every(([k, c]) => compare(facts[k], c))) ? decide(table, facts) : null;
}
