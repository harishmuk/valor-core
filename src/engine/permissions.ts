import type { GrantDef } from "../workspace/schema.js";
import type { Initiator } from "../ledger/state.js";

const RANK: Record<GrantDef["role"], number> = { none: 0, query: 1, reader: 2, proposer: 3, act: 4 };
export type Need = "query" | "reader" | "proposer" | "act";

export interface Decision {
  allowed: boolean;
  agent_grant?: string;
  initiator_grant?: string;
  reason: string;
}

function covers(grant: GrantDef, resource: string): boolean {
  if (grant.resource === resource) return true;
  // a grant on a whole source covers each of its named queries
  return resource.startsWith(grant.resource + "#");
}

function find(grants: GrantDef[], principal: string, resource: string, need: Need, goalId: string | undefined, now: Date): GrantDef | undefined {
  const matching = grants.filter(
    (g) =>
      // act is its own kind of access: it is granted only on resources, and a read grant never implies it
      (need === "act" ? g.role === "act" || g.role === "none" : g.role !== "act") &&
      g.principal === principal &&
      covers(g, resource) &&
      (!g.conditions.goals || (goalId !== undefined && g.conditions.goals.includes(goalId))) &&
      (!g.conditions.until || new Date(g.conditions.until) > now),
  );
  // an explicit "none" on the exact resource wins over a broader grant
  if (matching.some((g) => g.role === "none" && g.resource === resource)) return undefined;
  return matching.filter((g) => RANK[g.role] >= RANK[need]).sort((a, b) => b.resource.length - a.resource.length)[0];
}

/**
 * Access is what both the agent and the initiator of the work allow. Anything not granted is denied.
 * Work the owner started directly carries the owner's trust; work started by outside content carries its listener's trust.
 */
export function decide(
  grants: GrantDef[],
  agent: string | null,
  initiator: Initiator,
  resource: string,
  need: Need,
  goalId: string | undefined,
  now: Date,
): Decision {
  let agentGrant: GrantDef | undefined;
  if (agent) {
    agentGrant = find(grants, `agent:${agent}`, resource, need, goalId, now);
    if (!agentGrant) return { allowed: false, reason: `agent ${agent} has no ${need} grant on ${resource}` };
  }
  if (initiator.trust === "owner") return { allowed: true, agent_grant: agentGrant?.id, reason: "owner-initiated" };
  const levels = initiator.trust === "high" ? ["high", "low"] : ["low"];
  for (const lvl of levels) {
    const g = find(grants, `initiator:trust:${lvl}`, resource, need, goalId, now);
    if (g) return { allowed: true, agent_grant: agentGrant?.id, initiator_grant: g.id, reason: `initiator trust ${initiator.trust}` };
  }
  return { allowed: false, agent_grant: agentGrant?.id, reason: `work started by ${initiator.kind} with ${initiator.trust} trust may not read ${resource}` };
}

/**
 * May a play's own code step have VALOR act on a resource? Only with an explicit act grant to `play:<id>`
 * (never through an agent or initiator grant), and only for actions that do not need the owner's approval.
 */
export function decidePlay(grants: GrantDef[], playId: string, resource: string, goalId: string | undefined, now: Date): Decision {
  const g = find(grants, `play:${playId}`, resource, "act", goalId, now);
  return g ? { allowed: true, reason: `play ${playId} has act grant ${g.id}` } : { allowed: false, reason: `play ${playId} has no act grant on ${resource}` };
}
