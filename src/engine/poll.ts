import type { Engine } from "./engine.js";

/**
 * Pulls new rows from a source query and delivers each one to the source's listeners, once. A row's key is its
 * `message_id`, `id` or `key` field; keys already delivered are skipped, so a poll can run every tick with an
 * overlapping window (e.g. Gmail `newer_than:2d`) and never deliver a row twice or bloat the ledger.
 * Runs as VALOR itself (owner initiator), so the source needs no agent grant.
 */
export async function pollSource(
  eng: Engine,
  source: string,
  query: string,
  params: Record<string, unknown> = {},
  deliver: (row: Record<string, unknown>) => Promise<unknown> = (row) => eng.ingestEvent(source, row),
) {
  const rows = await eng.fetch(null, null, source, query, params);
  const s = await eng.state();
  const fresh = rows
    .map((r) => ({ r, key: String(r.message_id ?? r.id ?? r.key ?? "") }))
    .filter(({ key }) => key && !s.polled.has(`${source}:${key}`))
    // oldest first, so listeners see a thread in order
    .sort((a, b) => String(a.r.sent_at ?? "").localeCompare(String(b.r.sent_at ?? "")));
  const results: { key: string; result: unknown }[] = [];
  for (const { r, key } of fresh) results.push({ key, result: await deliver(r) });
  if (fresh.length) await eng.tx((tx) => eng.emit(tx, "source.polled", { source, query, keys: fresh.map((f) => f.key) }, { actor: "valor" }));
  return { rows: rows.length, delivered: fresh.length, skipped: rows.length - fresh.length, results };
}
