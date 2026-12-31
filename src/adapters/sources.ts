import { ImapMailbox } from './imap.js';
import type { DocumentRef } from '../ledger/documents.js';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Source } from '../defs/schemas.js';
import { Defined } from '../defs/loader.js';
import { getPath, render } from '../util/template.js';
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

/** Fill a FHIR search or read path, encoding each value for a URL. */
function encodeDeep(v: unknown): unknown {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return encodeURIComponent(String(v));
  if (Array.isArray(v)) return v.map(encodeDeep);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encodeDeep(x)]));
  return v;
}

/** Pick named fields from a resource. A path may end in "|base64" to decode an attachment, or "|join" to join a list. */
export function pickFields(resource: Record<string, unknown>, fields: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(fields)) {
    const [path, ...pipes] = spec.split('|').map((x) => x.trim());
    let v = getPath(resource, path);
    for (const p of pipes) {
      if (p === 'base64' && typeof v === 'string') v = Buffer.from(v, 'base64').toString('utf8');
      else if (p === 'join' && Array.isArray(v)) v = v.join(', ');
      else if (p.startsWith('after:') && typeof v === 'string') v = v.slice(v.lastIndexOf(p.slice(6)) + p.length - 6);
    }
    out[name] = v;
  }
  return out;
}

/**
 * FHIR R4 over HTTP, with the standard server-to-server sign-in (OAuth client
 * credentials). Read-only: VALOR searches and reads; it never writes.
 */
export class FhirClient {
  private token?: { value: string; until: number };
  constructor(private readonly cfg: { base_url: string; token_url?: string; client_id?: string; client_secret?: string }) {}

  private base(): string {
    return resolveSecret(this.cfg.base_url).replace(/\/$/, '');
  }

  private async auth(): Promise<Record<string, string>> {
    if (!this.cfg.client_id) return {};
    if (this.token && this.token.until > Date.now() + 30_000) return { authorization: `Bearer ${this.token.value}` };
    const tokenUrl = this.cfg.token_url ? resolveSecret(this.cfg.token_url) : `${new URL(this.base()).origin}/oauth2/token`;
    const r = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: resolveSecret(this.cfg.client_id), client_secret: resolveSecret(this.cfg.client_secret ?? '') }),
    });
    if (!r.ok) throw new Error(`FHIR sign-in failed: HTTP ${r.status}`);
    const j = (await r.json()) as { access_token: string; expires_in?: number };
    this.token = { value: j.access_token, until: Date.now() + (j.expires_in ?? 300) * 1000 };
    return { authorization: `Bearer ${j.access_token}` };
  }

  async get(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const url = /^https?:/.test(path) ? path : `${this.base()}/${path.replace(/^\//, '')}`;
    const r = await fetch(url, { headers: { accept: 'application/fhir+json', ...(await this.auth()) } });
    const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: r.status, body };
  }

  /** A read (Type/id) gives one resource or none; a search gives every match, following next links up to `pages`. */
  async resources(path: string, pages = 10): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    let next: string | undefined = path;
    for (let i = 0; next && i < pages; i++) {
      const { status, body } = await this.get(next);
      if (status === 404 || status === 410) return out;
      if (status >= 400) throw new Error(`FHIR ${status} on ${next}`);
      if (body.resourceType !== 'Bundle') return [body];
      for (const e of (body.entry as { resource?: Record<string, unknown>; search?: { mode?: string } }[]) ?? []) {
        if (e.resource && e.search?.mode !== 'include') out.push(e.resource);
      }
      next = ((body.link as { relation: string; url: string }[]) ?? []).find((l) => l.relation === 'next')?.url;
    }
    return out;
  }
}

export class SourceRegistry implements Sources {
  private cache = new Map<string, Record<string, unknown>[]>();
  private fhir = new Map<string, FhirClient>();
  private mailboxes = new Map<string, ImapMailbox>();
  /** Where files read from a source (mail attachments) are kept; the engine sets it. */
  storeDocument?: (f: { name: string; type?: string; bytes: Buffer; source: string }) => Promise<DocumentRef>;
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

  private async keep(f: { name: string; type?: string; bytes: Buffer; source: string }): Promise<DocumentRef> {
    if (!this.storeDocument) throw new Error('no document store: attachments cannot be kept');
    return this.storeDocument(f);
  }

  async query(source: string, query: string, params: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const d = this.defs[source];
    if (!d) throw new Error(`Unknown source ${source}`);
    const s = d.def;
    const q = s.queries[query];
    if (!q) throw new Error(`Source ${source} has no query ${query}`);
    // A filter whose parameter wasn't given is no filter: { from: "{{from}}" } with no from reads as from: "".
    const spec = Object.fromEntries(
      Object.entries(render(q, params) as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'string' && /^\{\{[^}]+\}\}$/.test(v) ? '' : v]),
    ) as Record<string, unknown>;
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
        const v = (k: string) => (spec[k] === undefined || spec[k] === '' ? '' : resolveSecret(String(spec[k])));
        return all
          .filter((m) => !v('from') || norm(m.from) === norm(v('from')))
          .filter((m) => !v('to') || m.to.map(norm).includes(norm(v('to'))))
          .filter((m) => !v('id') || m.id === v('id') || (m as { messageId?: string }).messageId === v('id'))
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
      case 'imap': {
        // A real mailbox, read-only: { mailbox, since_days, from, to, id } -> one row per message, attachments kept as documents.
        let box = this.mailboxes.get(source);
        if (!box) this.mailboxes.set(source, (box = new ImapMailbox(source, s.config as never, (f) => this.keep(f))));
        const opt = (k: string) => (spec[k] === undefined || spec[k] === '' ? undefined : resolveSecret(String(spec[k])));
        return box.messages({ mailbox: String(spec.mailbox ?? 'INBOX'), sinceDays: Number(spec.since_days ?? 7), from: opt('from'), to: opt('to'), id: opt('id') });
      }
      case 'web': {
        // A public web page as text, by address: { url } -> [{ url, status, title, text }]. Read only.
        const url = String(spec.url ?? '');
        if (!/^https?:\/\//.test(url)) return [];
        return [await fetchPage(url, Number(s.config.timeout_ms ?? 15000))];
      }
      case 'fhir': {
        // A query is { search: "Type?param={{x}}" } or { read: "Type/{{id}}" }, with optional fields to pick.
        const raw = s.queries[query] as { search?: string; read?: string; fields?: Record<string, string> };
        const path = String(render(raw.search ?? raw.read ?? '', encodeDeep(params) as Record<string, unknown>));
        if (/\{\{/.test(path)) return []; // a parameter was not given: nothing to look up
        let client = this.fhir.get(source);
        if (!client) this.fhir.set(source, (client = new FhirClient(s.config as never)));
        const found = await client.resources(path);
        return raw.fields ? found.map((r) => pickFields(r, raw.fields!)) : found;
      }
    }
  }
}

/** Fetch a web page and keep its text: tags, scripts and styles dropped, entities decoded, at most 2 MB read. */
export async function fetchPage(url: string, timeoutMs = 15000): Promise<Record<string, unknown>> {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'VALOR-verifier/1 (read-only check of a cited page)', accept: 'text/html,text/plain,*/*' } });
  const reader = r.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size > 2_000_000) {
      await reader.cancel();
      break;
    }
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  const html = /html/i.test(r.headers.get('content-type') ?? '') || /<html|<body/i.test(raw);
  const title = html ? (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw)?.[1] ?? '').trim() : '';
  const text = html
    ? raw
        .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
        .replace(/\s+/g, ' ')
        .trim()
    : raw;
  return { url, status: r.status, title, text };
}
