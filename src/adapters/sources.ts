import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Source } from '../defs/schemas.js';
import { Defined } from '../defs/loader.js';
import { render } from '../util/template.js';
import { resolveSecret } from '../util/vault.js';

/**
 * Sources: read-only connections to data. VALOR reads them to build context
 * and to check work against the real world; it never writes to them.
 */
export interface Sources {
  query(source: string, query: string, params: Record<string, unknown>): Promise<Record<string, unknown>[]>;
  has(source: string, query?: string): boolean;
}

export interface MailMessage {
  id: string;
  from: string;
  to: string[];
  subject: string;
  text: string;
  created: string;
  inReplyTo?: string;
  messageId?: string;
}

function norm(v: unknown): string {
  return String(v ?? '').trim().toLowerCase();
}

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v === undefined || v === null || v === '') return true;
    const rv = row[k];
    if (Array.isArray(rv)) return rv.map(norm).includes(norm(v));
    return norm(rv) === norm(v);
  });
}

/** Mailpit: the local mail catcher. Agents send through it; VALOR reads it. */
export class MailpitClient {
  constructor(private readonly api: string) {}

  async all(): Promise<MailMessage[]> {
    const out: MailMessage[] = [];
    let start = 0;
    for (;;) {
      const r = await fetch(`${this.api}/messages?start=${start}&limit=200`);
      if (!r.ok) throw new Error(`Mailpit ${r.status}`);
      const j = (await r.json()) as { messages: { ID: string }[]; total: number };
      for (const m of j.messages) out.push(await this.get(m.ID));
      start += j.messages.length;
      if (!j.messages.length || start >= j.total) break;
    }
    return out;
  }

  async get(id: string): Promise<MailMessage> {
    const r = await fetch(`${this.api}/message/${id}`);
    const m = (await r.json()) as {
      ID: string;
      From: { Address: string };
      To: { Address: string }[];
      Subject: string;
      Text: string;
      Date: string;
      MessageID?: string;
      InReplyTo?: string;
    };
    const headers = await fetch(`${this.api}/message/${id}/headers`).then((x) => (x.ok ? x.json() : {})).catch(() => ({})) as Record<string, string[]>;
    return {
      id: m.ID,
      from: m.From?.Address ?? '',
      to: (m.To ?? []).map((t) => t.Address),
      subject: m.Subject ?? '',
      text: (m.Text ?? '').replace(/\r\n/g, '\n').trim(),
      created: m.Date,
      messageId: m.MessageID,
      inReplyTo: headers['In-Reply-To']?.[0] ?? m.InReplyTo,
    };
  }

  async clear(): Promise<void> {
    await fetch(`${this.api}/messages`, { method: 'DELETE' });
  }
}

export class SourceRegistry implements Sources {
  private cache = new Map<string, Record<string, unknown>[]>();
  constructor(
    private readonly defs: Record<string, Defined<Source>>,
    private readonly baseDir: string,
  ) {}

  has(source: string, query?: string): boolean {
    const s = this.defs[source]?.def;
    return !!s && (!query || !!s.queries[query]);
  }

  private rowsFromFile(s: Source, layerDir: string): Record<string, unknown>[] {
    const rel = String(s.config.path ?? '');
    const p = [resolve(this.baseDir, rel), resolve(layerDir, rel)].find((x) => existsSync(x));
    if (!p) throw new Error(`Source ${s.id}: file not found: ${rel}`);
    // Re-read when the file changes: a source shows the world as it is now.
    const key = `${p}@${statSync(p).mtimeMs}`;
    if (!this.cache.has(key)) this.cache.set(key, JSON.parse(readFileSync(p, 'utf8')));
    return this.cache.get(key)!;
  }

  async query(source: string, query: string, params: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const d = this.defs[source];
    if (!d) throw new Error(`Unknown source ${source}`);
    const s = d.def;
    const q = s.queries[query];
    if (!q) throw new Error(`Source ${source} has no query ${query}`);
    const spec = render(q, params) as Record<string, unknown>;
    switch (s.connector) {
      case 'file': {
        const rows = this.rowsFromFile(s, resolve(d.path, '..', '..'));
        const where = (spec.find ?? spec.filter ?? {}) as Record<string, unknown>;
        const found = rows.filter((r) => matches(r, where));
        return spec.find ? found.slice(0, 1) : found;
      }
      case 'mailpit': {
        const client = new MailpitClient(resolveSecret(String(s.config.api ?? 'secret://VALOR_MAIL_API')));
        const all = await client.all();
        return all
          .filter((m) => !spec.from || norm(m.from) === norm(spec.from))
          .filter((m) => !spec.to || m.to.map(norm).includes(norm(spec.to)))
          .filter((m) => !spec.subject_contains || norm(m.subject).includes(norm(spec.subject_contains)))
          .map((m) => ({ ...m }));
      }
      case 'http': {
        const url = new URL(resolveSecret(String(s.config.url)));
        for (const [k, v] of Object.entries((spec.params ?? {}) as Record<string, unknown>)) url.searchParams.set(k, String(v));
        const r = await fetch(url);
        if (!r.ok) throw new Error(`Source ${source}: HTTP ${r.status}`);
        const j = await r.json();
        return Array.isArray(j) ? j : [j];
      }
    }
  }
}
