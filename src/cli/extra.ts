import { Engine } from '../runtime/engine.js';
import { UiExtensions } from '../ui/server.js';

/** Commands and UI pages added by later build steps (evals, replay, company updates). */
export const extraCommands: Record<string, (ws: string, pos: string[], flags: Record<string, string | true>, sets: Record<string, string>) => Promise<void>> = {};

export function uiExtensions(_engine: Engine): UiExtensions {
  return {};
}
