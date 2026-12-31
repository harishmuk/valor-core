import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import type { State } from './views.js';

/**
 * The version of the fold that made a snapshot: a hash of the views code itself.
 * When the code that folds entries into views changes, older snapshots no longer
 * match and start-up folds from the beginning again, so a snapshot can never
 * disagree with the history.
 */
export const VIEWS_VERSION = (() => {
  try {
    const file = fileURLToPath(new URL('./views.' + (import.meta.url.endsWith('.ts') ? 'ts' : 'js'), import.meta.url));
    return createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16);
  } catch {
    return 'unknown';
  }
})();

/** Load the latest snapshot made by this version of the fold, if any. */
export async function latestSnapshot(pool: pg.Pool, workspace: string): Promise<State | null> {
  const r = await pool.query(`SELECT state FROM view_snapshots WHERE workspace=$1 AND version=$2 ORDER BY seq DESC LIMIT 1`, [workspace, VIEWS_VERSION]);
  return r.rows[0] ? (r.rows[0].state as State) : null;
}

/** Save the views as of `state.lastSeq`, keeping only the two newest snapshots. */
export async function saveSnapshot(pool: pg.Pool, workspace: string, state: State): Promise<void> {
  await pool.query(`INSERT INTO view_snapshots (workspace, seq, version, state) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [workspace, state.lastSeq, VIEWS_VERSION, JSON.stringify(state)]);
  await pool.query(
    `DELETE FROM view_snapshots WHERE workspace=$1 AND seq NOT IN (SELECT seq FROM view_snapshots WHERE workspace=$1 ORDER BY seq DESC LIMIT 2)`,
    [workspace],
  );
}
