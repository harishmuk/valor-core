import { Play } from '../defs/schemas.js';
import { State } from '../ledger/views.js';

/**
 * A play's funnel, read from the ledger: how many runs started, how many got
 * through each step, and how many outcomes were met (in all, and in the last
 * seven days). Test runs are left out.
 */
export interface Funnel {
  started: number;
  finished: number;
  steps: { id: string; done: number; skipped: number; failed: number }[];
  outcomes: { id: string; met: number; missed: number; metThisWeek: number }[];
}

const WEEK = 7 * 86_400_000;

export function playFunnel(s: State, play: Play, now: number): Funnel {
  const runs = Object.values(s.playruns).filter((r) => !r.test && r.play === play.id);
  const count = (id: string, status: string) => runs.filter((r) => r.steps[id]?.status === status).length;
  const outcomes = play.outcomes.map((o) => {
    const seen = runs.flatMap((r) => Object.entries(r.outcomes).filter(([k]) => k === o.id || k.startsWith(`${o.id}#`)).map(([, v]) => v));
    return {
      id: o.id,
      met: seen.filter((v) => v.met).length,
      missed: seen.filter((v) => !v.met).length,
      metThisWeek: seen.filter((v) => v.met && now - new Date(v.at).getTime() <= WEEK).length,
    };
  });
  return {
    started: runs.length,
    finished: runs.filter((r) => r.status === 'done').length,
    steps: play.steps.map((st) => ({ id: st.id, done: count(st.id, 'done'), skipped: count(st.id, 'skipped'), failed: count(st.id, 'failed') })),
    outcomes,
  };
}
