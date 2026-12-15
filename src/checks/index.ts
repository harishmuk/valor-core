import { CheckResult } from '../ledger/types.js';
import { CheckSpec } from '../defs/schemas.js';
import { Sources } from '../adapters/sources.js';
import { getPath, render } from '../util/template.js';
import { stableHash } from '../util/ids.js';

/**
 * The core's check library. Plays name checks and give them parameters; they
 * never ship code of their own. Every check looks at the work itself, and
 * where it says so, at the real source; never at the actor's report.
 */
export interface CheckContext {
  input: Record<string, unknown>;
  item?: unknown;
  sources: Sources;
  judge?: Judge;
}

/** Judgment checks (rubrics) use a model through this interface, when one is configured. */
export interface Judge {
  rubric(criteria: string, work: unknown): Promise<{ pass: boolean; reason: string }>;
}

type Run = (spec: Record<string, unknown>, work: unknown, ctx: CheckContext) => Promise<CheckResult> | CheckResult;

function norm(v: unknown): string {
  return String(v ?? '').trim().toLowerCase();
}
function asList(v: unknown): unknown[] | null {
  return Array.isArray(v) ? v : null;
}
const ok = (name: string, detail?: string): CheckResult => ({ name, pass: true, detail });

/** Text compared word for word: spacing, line breaks, letter case and curly quotes do not count. */
function flat(t: unknown): string {
  return String(t ?? '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Is a value written in a piece of text? Numbers as whole numbers ("7" matches "7 mm" or "7.0", not "17"); words with - and _ read as spaces. */
export function valueInText(value: unknown, text: string): boolean {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()))) {
    const n = String(Number(value)).replace('.', '\\.');
    return new RegExp(`(?<![\\d.])${n}(?:\\.0+)?(?!\\d|\\.\\d)`).test(text);
  }
  const words = (x: string) => x.toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return words(text).includes(words(String(value)));
}
const bad = (name: string, detail: string): CheckResult => ({ name, pass: false, detail });

export const CHECKS: Record<string, { params: string[]; needs?: 'source' | 'model'; run: Run }> = {
  count: {
    params: ['path', 'equals', 'min', 'max'],
    run: (s, work) => {
      const list = asList(getPath(work, s.path as string));
      if (!list) return bad('count', `${s.path ?? 'output'} is not a list`);
      const n = list.length;
      if (s.equals !== undefined && n !== Number(s.equals)) return bad('count', `expected ${s.equals}, got ${n}`);
      if (s.min !== undefined && n < Number(s.min)) return bad('count', `expected at least ${s.min}, got ${n}`);
      if (s.max !== undefined && n > Number(s.max)) return bad('count', `expected at most ${s.max}, got ${n}`);
      return ok('count', `${n}`);
    },
  },
  unique: {
    params: ['path', 'key'],
    run: (s, work) => {
      const list = asList(getPath(work, s.path as string));
      if (!list) return bad('unique', `${s.path} is not a list`);
      const seen = new Set<string>();
      for (const el of list) {
        const k = norm(getPath(el, s.key as string));
        if (seen.has(k)) return bad('unique', `duplicate ${s.key}: ${k}`);
        seen.add(k);
      }
      return ok('unique');
    },
  },
  required_fields: {
    params: ['path', 'fields'],
    run: (s, work) => {
      const target = getPath(work, s.path as string);
      const els = s.path ? asList(target) : [target];
      if (!els) return bad('required_fields', `${s.path} is not a list`);
      const fields = (s.fields as string[]) ?? [];
      for (const [i, el] of els.entries()) {
        for (const f of fields) {
          const v = getPath(el, f);
          if (v === undefined || v === null || String(v).trim() === '') return bad('required_fields', `${s.path ? `row ${i + 1}: ` : ''}missing ${f}`);
        }
      }
      return ok('required_fields');
    },
  },
  equals: {
    params: ['field', 'value'],
    run: (s, work) => {
      const v = getPath(work, s.field as string);
      return norm(v) === norm(s.value) ? ok('equals') : bad('equals', `${s.field} is "${v}", expected "${s.value}"`);
    },
  },
  each_equals: {
    params: ['path', 'field', 'value'],
    run: (s, work) => {
      const list = asList(getPath(work, s.path as string));
      if (!list) return bad('each_equals', `${s.path} is not a list`);
      const off = list.filter((el) => norm(getPath(el, s.field as string)) !== norm(s.value));
      return off.length ? bad('each_equals', `${off.length} row(s) where ${s.field} is not ${s.value}`) : ok('each_equals');
    },
  },
  contains: {
    params: ['field', 'all'],
    run: (s, work) => {
      const v = norm(getPath(work, s.field as string));
      const missing = ((s.all as unknown[]) ?? []).filter((x) => !v.includes(norm(x)));
      return missing.length ? bad('contains', `${s.field} does not mention: ${missing.join(', ')}`) : ok('contains');
    },
  },
  excludes: {
    params: ['field', 'any'],
    run: (s, work) => {
      const v = norm(getPath(work, s.field as string));
      const found = ((s.any as unknown[]) ?? []).filter((x) => v.includes(norm(x)));
      return found.length ? bad('excludes', `${s.field} mentions what it must not: ${found.join(', ')}`) : ok('excludes');
    },
  },
  matches_source: {
    params: ['path', 'source', 'query', 'key', 'fields', 'sample'],
    needs: 'source',
    run: async (s, work, ctx) => {
      const list = asList(getPath(work, s.path as string));
      if (!list) return bad('matches_source', `${s.path} is not a list`);
      const sample = s.sample === undefined ? 1 : Number(s.sample);
      const key = s.key as string;
      const fields = (s.fields as string[]) ?? [];
      const picked = list.filter((el) => sample >= 1 || parseInt(stableHash(getPath(el, key)).slice(0, 4), 16) / 0xffff < sample);
      for (const el of picked) {
        const k = getPath(el, key);
        const rows = await ctx.sources.query(s.source as string, s.query as string, { [key]: k });
        if (!rows.length) return bad('matches_source', `${key} ${k} is not in ${s.source}`);
        for (const f of fields) {
          if (norm(getPath(el, f)) !== norm(rows[0][f])) return bad('matches_source', `${k}: ${f} says "${getPath(el, f)}", ${s.source} says "${rows[0][f]}"`);
        }
      }
      return ok('matches_source', `${picked.length} of ${list.length} checked against ${s.source}`);
    },
  },
  read_back: {
    // fields: record path → the value it must have (for an action, filled from the approved parameters).
    params: ['source', 'query', 'key', 'fields'],
    needs: 'source',
    run: async (s, work, ctx) => {
      const id = getPath(work, 'pointer.id') ?? getPath(work, (s.key as string) ?? 'id');
      if (id === undefined || id === null || id === '') return bad('read_back', 'no pointer or id was handed in');
      const rows = await ctx.sources.query(s.source as string, s.query as string, { id });
      if (!rows.length) return bad('read_back', `${id} not found in ${s.source}`);
      const off = Object.entries((s.fields as Record<string, unknown>) ?? {}).filter(([path, want]) => norm(getPath(rows[0], path)) !== norm(want));
      if (off.length) return bad('read_back', `${id} in ${s.source} differs from what was approved: ${off.map(([p, w]) => `${p} is "${getPath(rows[0], p)}", expected "${w}"`).join('; ')}`);
      return ok('read_back', `found ${id} in ${s.source}${s.fields ? ', matching what was approved' : ''}`);
    },
  },
  quote_in_source: {
    // Each item carries a quote; the quote must appear word for word in the source text and contain each named value.
    params: ['path', 'quote', 'values', 'source', 'query', 'params', 'text', 'count_field'],
    needs: 'source',
    run: async (s, work, ctx) => {
      const list = asList(getPath(work, s.path as string));
      if (!list) return bad('quote_in_source', `${s.path} is not a list`);
      if (s.count_field) {
        const n = Number(getPath(work, s.count_field as string));
        if (n !== list.length) return bad('quote_in_source', `${s.count_field} says ${n}, but ${list.length} item(s) were quoted`);
      }
      if (!list.length) return ok('quote_in_source', 'nothing to quote');
      const rows = await ctx.sources.query(s.source as string, s.query as string, (s.params as Record<string, unknown>) ?? {});
      if (!rows.length) return bad('quote_in_source', `the source document was not found in ${s.source}`);
      const text = flat(getPath(rows[0], (s.text as string) ?? 'text'));
      const quoteField = (s.quote as string) ?? 'quote';
      for (const [i, el] of list.entries()) {
        const quote = getPath(el, quoteField);
        if (!quote || !String(quote).trim()) return bad('quote_in_source', `item ${i + 1}: no quote`);
        if (!text.includes(flat(quote))) return bad('quote_in_source', `item ${i + 1}: "${String(quote).slice(0, 80)}" is not in the source`);
        for (const f of (s.values as string[]) ?? []) {
          const v = getPath(el, f);
          if (v === undefined || v === null || v === '') return bad('quote_in_source', `item ${i + 1}: no ${f}`);
          if (!valueInText(v, flat(quote))) return bad('quote_in_source', `item ${i + 1}: ${f} is ${v}, but the quote says "${String(quote).slice(0, 80)}"`);
        }
      }
      return ok('quote_in_source', `${list.length} quote(s) found word for word, each containing its values`);
    },
  },
  rubric: {
    params: ['criteria'],
    needs: 'model',
    run: async (s, work, ctx) => {
      if (!ctx.judge) return bad('rubric', 'no model configured for judgment checks');
      const r = await ctx.judge.rubric(String(s.criteria), work);
      return { name: 'rubric', pass: r.pass, detail: r.reason };
    },
  },
  // Action checks: run by the verifier around a go-ahead (see runtime/verifier.ts).
  sent_exactly: { params: ['source', 'query'], needs: 'source', run: () => bad('sent_exactly', 'runs only as an action check') },
};

export async function runChecks(specs: CheckSpec[], work: unknown, ctx: CheckContext): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  for (const raw of specs) {
    // The current item, when there is one, is {{item}}; otherwise an input called item stays readable.
    const spec = render(raw, { ...ctx.input, input: ctx.input, ...(ctx.item !== undefined ? { item: ctx.item } : {}) }) as Record<string, unknown>;
    const def = CHECKS[String(spec.check)];
    if (!def) {
      out.push(bad(String(spec.check), 'unknown check'));
      continue;
    }
    try {
      out.push(await def.run(spec, work, ctx));
    } catch (e) {
      out.push(bad(String(spec.check), `check failed to run: ${(e as Error).message}`));
    }
  }
  return out;
}
