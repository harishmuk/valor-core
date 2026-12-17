# Next: goal-led work and agent handoff

Status: agreed, not built. Saved 2026-12-17.

VALOR must not become a rigid system. Work can start from a goal alone, with an
agent working out how to reach it, or from a detailed play. Where a play gives no
guidance, the work goes to an agent. The rules on what must be true stay strict:
the append-only ledger, the gatekeeper, no agent approving or verifying its own
work, guards, and independent verification. The way the work gets done stays
open.

## Where the code differs from the design today

1. Goal alone: the agent's plan has to be written in the play step format, and
   then VALOR's loop runs it step by step. The agent writes the plan but never
   does the work toward the goal.
2. Gaps in a play: when a play has no guidance (no matching table row), the run
   can only stop or go to a person. It cannot go to an agent.
3. Plays from runs: VALOR proposes saving a play after N runs only because the
   plan was already in step format. Free agent work needs the play written from
   what actually happened.

## Changes

**A. Goal-led work.** A goal with no play becomes a planning task for an agent.
The plan is plain text: the approach, the resources it will read, and a list of
the external actions it expects (emails, orders), so the owner sees up front
which guards will apply. The owner approves the plan. Approval is required for
the first runs and relaxes after them, as the goal's existing
`runs_reviewed_by_owner` setting says. The agent then gets one task, "pursue
the goal", with the approved plan, works with its own tools and posts progress
to the ledger. Every external action still asks for a go-ahead and passes the
guards. The goal is done when its `done_when` checks pass against the
resources, never on the agent's word.

**B. Delegation.** A goal-led agent may create tasks for people and for other
agents. Each task is posted through the gatekeeper and tracked like any other.

**C. Gaps in a play go to an agent by default.** When a play has no guidance
for a case (no matching row in a table, or a step marked open), that step
becomes a task for an agent. The agent gets the goal, its success criteria and
what the run knows so far, and proposes the next step. Its result passes the
same checks and guards. A play author can turn this off for a step to send the
gap to a person instead.

**D. Plays from runs.** After `propose_play_after` verified runs that met the
goal, an agent writes a play file from the ledger of those runs (the tasks
done, the actions taken, the decisions made). It is compiled, replayed on past
cases and approved by the owner.

## How to prove it

In `valor-example-customer`, a new goal with no play: quotes for 5,000
corrugated boxes within two weeks. It counts as done when qualified quotes
arrive in the mailbox, not when requests are sent. The agent plans, the buyer
approves, the agent finds suppliers, each outgoing email waits for approval,
VALOR tracks the replies, and after a few runs VALOR proposes the play. Test
it with a scripted agent and with Claude live.

Nothing here is specific to any one company or industry.
