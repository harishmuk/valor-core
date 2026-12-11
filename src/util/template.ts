/** Read a dotted path such as "item.email" or "suppliers" from a value. */
export function getPath(value: unknown, path: string | undefined): unknown {
  if (!path) return value;
  let cur: unknown = value;
  for (const part of path.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Fill {{name}} placeholders from a context. A string that is exactly one
 * placeholder keeps the value's type (so "{{shortlist_size}}" can be a number).
 */
export function render(value: unknown, ctx: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const whole = /^\{\{\s*([\w.]+)\s*\}\}$/.exec(value);
    if (whole) {
      const v = getPath(ctx, whole[1]);
      return v === undefined ? value : v;
    }
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, p) => {
      const v = getPath(ctx, p);
      return v === undefined || v === null ? m : String(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => render(v, ctx));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, render(v, ctx)]));
  }
  return value;
}

/** Placeholders left unfilled after render, e.g. ["{{fill}}"]. */
export function unfilled(value: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') out.push(...(v.match(/\{\{\s*[\w.]+\s*\}\}/g) ?? []));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(value);
  return out;
}
