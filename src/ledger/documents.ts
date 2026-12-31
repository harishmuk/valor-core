import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';

/** A file that came in with a request, as entries and briefs refer to it. */
export interface DocumentRef {
  id: string;
  name: string;
  type: string;
  size: number;
  sha256: string;
}

/**
 * Store a file once (the same bytes under the same name get the same id) and
 * return its reference. Files are content, not history: kept as they arrived.
 */
export async function putDocument(pool: pg.Pool, workspace: string, f: { name: string; type?: string; bytes: Buffer; source: string }): Promise<DocumentRef> {
  const sha256 = createHash('sha256').update(f.bytes).digest('hex');
  const name = f.name.replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 200) || 'file';
  const id = `doc_${createHash('sha256').update(`${sha256}:${name}`).digest('hex').slice(0, 16)}`;
  const type = f.type || 'application/octet-stream';
  await pool.query(
    `INSERT INTO documents (workspace, id, name, content_type, size, sha256, bytes, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
    [workspace, id, name, type, f.bytes.length, sha256, f.bytes, f.source],
  );
  return { id, name, type, size: f.bytes.length, sha256 };
}

export async function getDocument(pool: pg.Pool, workspace: string, id: string): Promise<(DocumentRef & { bytes: Buffer }) | null> {
  const r = await pool.query(`SELECT id, name, content_type, size, sha256, bytes FROM documents WHERE workspace=$1 AND id=$2`, [workspace, id]);
  const row = r.rows[0];
  return row ? { id: row.id, name: row.name, type: row.content_type, size: Number(row.size), sha256: row.sha256, bytes: row.bytes } : null;
}

/**
 * Links an agent can open without VALOR's API token: the document id and an expiry,
 * signed with a key derived from a secret the API knows. Agents work with their
 * own access; this is the one thing VALOR hands them, and only for files that came
 * in with the work they were given.
 */
const linkKey = (secret: string) => createHash('sha256').update(`valor-document-links:${secret}`).digest();

export function signDocumentLink(baseUrl: string, id: string, secret: string, expiresAt: Date): string {
  const exp = Math.floor(expiresAt.getTime() / 1000);
  const sig = createHmac('sha256', linkKey(secret)).update(`${id}.${exp}`).digest('base64url');
  return `${baseUrl.replace(/\/$/, '')}/v1/documents/${id}?exp=${exp}&sig=${sig}`;
}

export function documentLinkValid(id: string, exp: string | null, sig: string | null, secret: string, now: Date): boolean {
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) * 1000 < now.getTime()) return false;
  const want = Buffer.from(createHmac('sha256', linkKey(secret)).update(`${id}.${exp}`).digest('base64url'));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Every document reference inside a value (a request's input, a brief's material), with a fresh signed link. */
export function linkDocuments<T>(value: T, link: (id: string) => string): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const o = v as Record<string, unknown>;
    const out = Object.fromEntries(Object.entries(o).map(([k, x]) => [k, walk(x)]));
    if (typeof o.id === 'string' && /^doc_[0-9a-f]{16}$/.test(o.id) && typeof o.sha256 === 'string') out.url = link(o.id);
    return out;
  };
  return walk(value) as T;
}
