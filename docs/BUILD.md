# Build plan: what core covers and what comes next

The implementation plan proposed TypeScript + Temporal + Postgres + git + email/MCP in ten steps. Building the core changed one thing about that plan: **infrastructure is an adapter, not a foundation.** The concepts are the product, and each concrete choice is swappable per deployment.

## Reconciled decisions

| Plan said | Core does | Why |
|---|---|---|
| Temporal runs the loop | The loop is a pure `tick()` over an event-sourced ledger. Timers are due times in state. Any scheduler can call `valor tick` (cron, Cloud Scheduler, a Temporal schedule). | Durability comes from the append-only log, not the runtime. Nothing to host to try VALOR. |
| Postgres is the store | `EventStore` port with memory, JSONL file and Postgres adapters. Postgres enforces append-only with a trigger. | Files for Claude Code / Codex use; Postgres for deployments. |
| ATOS naming | VALOR everywhere. Goal -> Play -> Task -> Skill. | Decided. |
| Dashboard / Slack as surfaces | CLI + MCP server. Inbox is a query. Dashboard optional, later. | Must run fully from Claude Code or Codex. |
| Approvals from the app | Corrections are files in `corrections/`, authenticated by git signature, opt-in local CLI, or a cited chat message, and must come from the goal owner. | Approvals count only from the owner's own identity. |
| Playbooks as product modules | `playbook.yaml` `extends`, nearest layer wins, `override: true` merges plays. Workspace is the last layer. | General purpose: no vertical in core. |

## Plan steps

| # | Step | Status |
|---|---|---|
| 1 | Workspace files and schemas (PLAY.md, SKILL.md, GOAL.md, agents, sources, grants, listeners, guards, corrections) | Core |
| 2 | Ledger: events, replay, concurrency, trace | Core |
| 3 | Agent contract: list, claim, context, heartbeat, checkpoint (STATE.md), ask, submit, propose; email and MCP bindings | Core |
| 4 | Loop: route, wake, chase, verify, rework, reassign, escalate, close, records | Core |
| 5 | Plays: steps, children, waits, approvals, outcomes | Core |
| 6 | Draft, approve, go: standing and batch approvals, pacing, guards, breach detection | Core |
| 7 | Listeners, sources, permissions | Core |
| 8 | Evals and learn | Core |
| 9 | First playbook | harishmuk/valor-playbooks `outbound-email` |
| 10 | Customer workspace deployment: rehearsal mode, `valor init --deploy`, `valor doctor`, `valor poll`, Gmail transport and read-only Gmail connector, company resources in the vault (actuators, `approval.act`, `act`), one mailbox adapter for every provider (IMAP/SMTP, `valor mailbox add`), DNS connector, Secret Manager, GCS, deployment profiles, Cloud Run + Cloud Scheduler template | Core; first workspace is Selfplay's own |

## Not in core, on purpose

- Agent runtimes and tools: agents own them. VALOR only reads data for them through read-only tokens.
- A model: VALOR's own decisions are code. Judgment is a task for an agent (a rubric check goes to a peer agent).
- Vertical knowledge: it lives in playbooks.
