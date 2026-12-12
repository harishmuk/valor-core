import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Play } from './schemas.js';
import { resourceAliases, splitFrontMatter } from './loader.js';

/** A play file's text as a play and its body. */
export function readPlayText(text: string): { play: Play; body: string } {
  const { data, body } = splitFrontMatter(text);
  return { play: Play.parse(resourceAliases(data)), body };
}

/**
 * A play as it was at a given version, from a layer's folder: the file as it
 * stands, or the layer's git history (every approved change is committed).
 * This is how a run keeps its own version of a play across restarts.
 */
export function playAtVersion(layerDir: string, playId: string, version: number): Play | null {
  const rel = `plays/${playId}/PLAY.md`;
  const current = join(layerDir, rel);
  if (existsSync(current)) {
    const p = readPlayText(readFileSync(current, 'utf8')).play;
    if (p.version === version) return p;
  }
  if (!existsSync(join(layerDir, '.git'))) return null;
  let revs: string[] = [];
  try {
    revs = execFileSync('git', ['-C', layerDir, 'log', '--format=%H', '--', rel], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split('\n').filter(Boolean);
  } catch {
    return null;
  }
  for (const rev of revs) {
    try {
      const p = readPlayText(execFileSync('git', ['-C', layerDir, 'show', `${rev}:${rel}`], { stdio: ['ignore', 'pipe', 'ignore'] }).toString()).play;
      if (p.version === version) return p;
    } catch {
      // not parseable at that revision
    }
  }
  return null;
}
