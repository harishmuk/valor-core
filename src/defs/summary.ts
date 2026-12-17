import { Compare, Play, Step } from './schemas.js';
import { readPlayText } from './history.js';

/**
 * A play in plain words, for the top of its file. VALOR writes it from the
 * definition below it and rewrites it whenever it writes the file, so it is
 * never edited by hand: the definition is what runs.
 */

const START = '# ---- In plain words (written by VALOR from the definition below; edits here are lost) ----';
const END = '# ---- End of plain words ----';

/** "{{steps.recommend.order}}" reads as "[order]". */
function words(s: unknown): string {
  return String(s ?? '')
    .replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, path: string) => `[${path.split('.').filter((p) => !/^\d+$/.test(p)).at(-1)?.replace(/_/g, ' ')}]`)
    .replace(/\s+/g, ' ')
    .trim();
}

function compared(c: Compare): string {
  if (c === null) return 'empty';
  if (typeof c === 'boolean') return c ? 'yes' : 'no';
  if (typeof c !== 'object') return `${words(c)}`;
  const parts: string[] = [];
  if (c.equals !== undefined) parts.push(`${words(c.equals)}`);
  if (c.not_equals !== undefined) parts.push(`not ${words(c.not_equals)}`);
  if (c.in) parts.push(`one of ${c.in.map(words).join(', ')}`);
  if (c.not_in) parts.push(`none of ${c.not_in.map(words).join(', ')}`);
  if (c.gte !== undefined) parts.push(`at least ${c.gte}`);
  if (c.gt !== undefined) parts.push(`over ${c.gt}`);
  if (c.lt !== undefined) parts.push(`under ${c.lt}`);
  if (c.lte !== undefined) parts.push(`at most ${c.lte}`);
  if (c.exists !== undefined) parts.push(c.exists ? 'present' : 'absent');
  return parts.join(' and ');
}

function onlyWhen(step: Step): string {
  if (!step.when) return '';
  const conds = Array.isArray(step.when) ? step.when : [step.when];
  return ` Only when ${conds.map((c) => `${words(c.value)} is ${compared(c.is)}`).join(' and ')}.`;
}

function result(r: Record<string, unknown>): string {
  return words(r.followup ?? r.action ?? Object.values(r)[0] ?? 'nothing');
}

function stepLines(step: Step, n: number): string[] {
  const each = step.foreach ? ` For each item of ${step.foreach}:` : '';
  const head = `${n}.${each}`;
  switch (step.kind) {
    case 'agent_task': {
      const who = step.actor === 'person' ? 'A person' : step.actor === 'service' ? 'A service' : 'An agent';
      const checks = step.done_checks.map((c) => c.check);
      return [`${head} ${who}: ${words(step.title)}${step.skill ? ` (skill ${step.skill})` : ''}.${checks.length ? ` VALOR checks: ${[...new Set(checks)].join(', ')}.` : ''}${onlyWhen(step)}`];
    }
    case 'action':
      return [`${head} Action ${step.action}: ${words(step.title)}. Guards apply before it runs; VALOR then confirms it with ${step.verify.check}.${onlyWhen(step)}`];
    case 'call_source':
      return [`${head} VALOR reads ${step.source} (${step.query}): ${words(step.title)}.${onlyWhen(step)}`];
    case 'inbox':
      return [`${head} A task for ${step.role ? `the ${step.role.replace(/_/g, ' ')}` : 'a person'}: ${words(step.title)}.${onlyWhen(step)}`];
    case 'wait':
      return [`${head} Wait ${step.for === 'time' ? `${step.duration}` : `for ${step.source} (${step.query})${step.timeout ? `, at most ${step.timeout}` : ''}`}: ${words(step.title)}.${onlyWhen(step)}`];
    case 'compute': {
      if (step.fn !== 'decide') return [`${head} Compute (${step.fn}): ${words(step.title)}.${onlyWhen(step)}`];
      const rows = (step.table ?? []).map((r, i) =>
        r.default ? `   Otherwise: ${result(r.result)}.` : `   ${i + 1}) If ${Object.entries(r.when ?? {}).map(([k, c]) => `${k.replace(/_/g, ' ')} is ${compared(c)}`).join(' and ') || 'always'}: ${result(r.result)}.`,
      );
      const gap = (step.table ?? []).at(-1)?.default ? [] : [`   A case no row covers goes to ${step.on_gap === 'person' ? 'a person' : 'an agent'}.`];
      return [`${head} A table decides: ${words(step.title)}. First matching row wins:${onlyWhen(step)}`, ...rows, ...gap];
    }
  }
}

/** The plain-words lines for a play. */
export function playSummary(play: Play): string[] {
  const inputs = Object.keys(play.inputs);
  return [
    `${play.title} (version ${play.version})`,
    ...(inputs.length ? [`Starts with: ${inputs.map((k) => k.replace(/_/g, ' ')).join(', ')}.`] : []),
    'Steps, in order:',
    ...play.steps.flatMap((s, i) => stepLines(s, i + 1)),
    ...play.outcomes.map((o) => `Done when ${o.id.replace(/_/g, ' ')}: VALOR checks ${o.source} (${o.query}) within ${words(o.within)} of step ${o.after_step}${o.on_miss ? `; if missed, a task: ${words(o.on_miss.inbox)}` : ''}.`),
    ...(play.first_runs_reviewed ? [`A person reviews the first ${play.first_runs_reviewed} runs.`] : []),
  ];
}

/** The comment block that goes right after the opening "---" of a play file. */
export function summaryBlock(play: Play): string {
  return [START, ...playSummary(play).map((l) => `# ${l}`), END].join('\n') + '\n';
}

/** A play file's text with its plain-words block written (or rewritten) from the definition. The definition itself is left exactly as it was. */
export function withSummary(text: string): string {
  const { play } = readPlayText(text);
  const open = /^---\r?\n/.exec(text);
  if (!open) return text;
  let rest = text.slice(open[0].length);
  if (rest.startsWith(START)) {
    const end = rest.indexOf(END);
    if (end >= 0) rest = rest.slice(end + END.length).replace(/^\r?\n/, '');
  }
  return `---\n${summaryBlock(play)}${rest}`;
}
