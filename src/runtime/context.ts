import { Ledger } from '../ledger/gatekeeper.js';
import { State } from '../ledger/views.js';
import { Workspace } from '../defs/loader.js';
import { Sources } from '../adapters/sources.js';
import { Judge } from '../checks/index.js';
import { Action, NewEntry, Entry, EntryType } from '../ledger/types.js';
import { stableHash } from '../util/ids.js';

/** What the runtime parts share: the ledger, the definitions, the sources and the current state. */
export interface RuntimeContext {
  ledger: Ledger;
  ws: Workspace;
  sources: Sources;
  state: State;
  judge?: Judge;
  append<T extends EntryType>(e: Omit<NewEntry<T>, 'workspace'>): Promise<Entry<T>>;
}

function normText(s: unknown): string {
  return String(s ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
}

/** The hash a go-ahead names: exactly this action, these parameters. */
export function actionHash(action: Action): string {
  if (action.kind === 'message.send') {
    const p = action.params;
    return stableHash({ kind: action.kind, to: normText(p.to).toLowerCase(), subject: normText(p.subject), body: normText(p.body) });
  }
  return stableHash(action);
}

export function messageHash(m: { to: string[]; subject: string; text: string }): string {
  return actionHash({ kind: 'message.send', params: { to: m.to[0] ?? '', subject: m.subject, body: m.text } });
}
