import { createHash } from 'node:crypto';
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
