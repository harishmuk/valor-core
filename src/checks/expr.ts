/**
 * A small, safe arithmetic language for checks that recompute numbers in code
 * instead of trusting a model's arithmetic:
 *
 *   quantity * unit_price
 *   sum(lines.extended) + freight.cost + fees
 *   (total - cost) / total
 *
 * Numbers, names (dotted paths into the value being checked), + - * /,
 * parentheses, and sum/min/max/count over a list field: sum(lines.extended)
 * adds the `extended` field of every element of `lines`. Nothing else: no
 * calls, no property access beyond paths, so a definition file can't run code.
 */
type Get = (path: string) => unknown;

export function evaluate(expr: string, get: Get): number {
  const tokens = expr.match(/\d+(\.\d+)?|[A-Za-z_][\w.]*|[-+*/(),]/g) ?? [];
  if (tokens.join('') !== expr.replace(/\s+/g, '')) throw new Error(`can't read "${expr}"`);
  let i = 0;
  const peek = () => tokens[i];
  const take = (t?: string) => {
    const x = tokens[i++];
    if (t && x !== t) throw new Error(`expected ${t} in "${expr}"`);
    return x;
  };
  const num = (v: unknown, what: string): number => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v.replace(/[$,\s]/g, '')) : NaN;
    if (!Number.isFinite(n)) throw new Error(`${what} is not a number (${JSON.stringify(v)})`);
    return n;
  };
  const listField = (path: string): number[] => {
    const dot = path.indexOf('.');
    const list = get(dot < 0 ? path : path.slice(0, dot));
    if (!Array.isArray(list)) throw new Error(`${path.split('.')[0]} is not a list`);
    if (dot < 0) return list.map((v, k) => num(v, `${path}[${k}]`));
    const field = path.slice(dot + 1);
    return list.map((el, k) => num(field.split('.').reduce<unknown>((o, p) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[p] : undefined), el), `${path.split('.')[0]}[${k}].${field}`));
  };
  const primary = (): number => {
    const t = take();
    if (t === undefined) throw new Error(`"${expr}" ends too soon`);
    if (t === '(') {
      const v = sumExpr();
      take(')');
      return v;
    }
    if (t === '-') return -primary();
    if (/^\d/.test(t)) return Number(t);
    if (['sum', 'min', 'max', 'count'].includes(t) && peek() === '(') {
      take('(');
      const path = take();
      take(')');
      if (t === 'count') {
        const list = get(path);
        if (!Array.isArray(list)) throw new Error(`${path} is not a list`);
        return list.length;
      }
      const xs = listField(path);
      if (t === 'sum') return xs.reduce((a, b) => a + b, 0);
      if (!xs.length) throw new Error(`${t}(${path}) of an empty list`);
      return t === 'min' ? Math.min(...xs) : Math.max(...xs);
    }
    if (/^[A-Za-z_]/.test(t)) return num(get(t), t);
    throw new Error(`unexpected "${t}" in "${expr}"`);
  };
  const product = (): number => {
    let v = primary();
    while (peek() === '*' || peek() === '/') {
      const op = take();
      const r = primary();
      v = op === '*' ? v * r : v / r;
    }
    return v;
  };
  const sumExpr = (): number => {
    let v = product();
    while (peek() === '+' || peek() === '-') {
      const op = take();
      const r = product();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  };
  const v = sumExpr();
  if (i !== tokens.length) throw new Error(`unexpected "${tokens[i]}" in "${expr}"`);
  return v;
}
