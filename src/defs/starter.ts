import { Guard } from './schemas.js';

/**
 * Starter guards that ship with the core. Money going out, messages to outside
 * people, publishing and deleting all need a person's approval. A company or
 * customer layer can add guards or tighten these; loosening one needs the
 * owner's approval (see the compiler).
 */
export const STARTER_GUARDS: Guard[] = [
  { id: 'money-out', title: 'Money going out needs approval', applies_to: { actions: ['money.out'] }, when: [], action: 'require_approval', approver: '*' },
  { id: 'message-external', title: 'Messages to outside people need approval', applies_to: { actions: ['message.send'] }, when: [], action: 'require_approval', approver: '*' },
  { id: 'publish', title: 'Publishing needs approval', applies_to: { actions: ['publish'] }, when: [], action: 'require_approval', approver: '*' },
  { id: 'delete', title: 'Deleting needs approval', applies_to: { actions: ['delete'] }, when: [], action: 'require_approval', approver: '*' },
];

/** How strict a guard action is; higher is stricter. */
export const STRICTNESS = { pause: 1, require_approval: 2, block: 3 } as const;
