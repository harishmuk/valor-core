/** Resolves a dotted path such as "inputs.customer" or "steps.draft.output.id" in a context object. */
export function getPath(ctx: unknown, path: string): unknown {
  let cur: any = ctx;
  for (const part of path.split(".")) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return cur;
}

const TOKEN = /\{\{\s*([\w.$-]+)\s*\}\}/g;

/**
 * Renders "{{path}}" tokens. A string that is exactly one token keeps the value's type,
 * so `for_each: "{{inputs.prospects}}"` yields the array itself.
 */
export function render<T = unknown>(value: T, ctx: unknown): T {
  if (typeof value === "string") {
    const whole = /^\{\{\s*([\w.$-]+)\s*\}\}$/.exec(value);
    if (whole) return getPath(ctx, whole[1]) as T;
    return value.replace(TOKEN, (_, p) => {
      const v = getPath(ctx, p);
      return v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
    }) as T;
  }
  if (Array.isArray(value)) return value.map((v) => render(v, ctx)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = render(v, ctx);
    return out as T;
  }
  return value;
}
