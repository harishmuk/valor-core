# VALOR core

**Verified Agent-work Ledger of Outcomes & Refinement.**

VALOR drives work through agents you already run and makes sure it is actually done. You give it a goal and a definition of done. It assigns tasks to agents, chases them, checks what comes back, sends it back for rework or to another agent, escalates to you when it must, writes verified results as records, and learns from what happened. It verifies the agents' *work*, not the agents.

This repository is the core: the same for everyone, with no domain built in. Domain knowledge arrives as **playbooks** (folders of plays that can extend other playbooks), and each customer's **workspace** is the last layer on top.

VALOR is not tied to a model, an interface or an infrastructure. Everything concrete sits behind a port, and the core ships simple local adapters. It runs fully from a terminal, Claude Code or Codex: state, corrections and records are files, and the `valor` CLI and MCP server are the controls. A dashboard is optional.

## The loop

```
assign -> wake -> chase -> verify -> rework / reassign -> escalate -> close -> learn
```

- **Assign**: route by scorecard (first-pass rate, then cost), a preferred agent, `acts_as`, concurrency, and eval gates.
- **Wake / chase**: nudge a quiet agent, re-invoke once, then time out and reassign with a handoff note.
- **Verify**: checks are schema, code, evidence, rubric (by a peer agent) and read-back. Nothing is done without evidence.
- **Rework / reassign / escalate**: two rework rounds, two agents, then the goal owner's inbox.
- **Close**: only code writes a record, after checks pass. A share of closed work is rechecked.
- **Learn**: timing tunes itself; owner corrections become proposed eval cases; repeated ad-hoc work becomes a proposed play. Instruction and check changes are never applied silently.

The ledger is an append-only event log. State is the log replayed, so every task has a full trace (`valor trace <id>`).

## Concepts

| | |
|---|---|
| **Goal** | `goals/<id>/GOAL.md`: owner, done-when, metric. The owner is the reviewer and the only identity whose approvals count. |
| **Play** | `plays/<id>/PLAY.md`: steps (agent, code, wait, wait_event, approval, children), checks, outputs, approvals, pacing, guards, outcome check. A step can carry a code-only `when` condition; a false one skips the step, and steps that follow only skipped steps skip too. Each execution is a play run. |
| **Task** | One unit of agent work inside a play run (or ad hoc). |
| **Skill** | `skills/<id>/SKILL.md`, the plain industry standard: how to do a task. |
| **Playbook** | A folder of plays and skills. `playbook.yaml` can `extend` another; the nearest layer wins, and `override: true` merges a play over the one below it. |
| **Agents** | `agents/<id>.yaml`: how VALOR reaches them (email, MCP, fixture), what they may act as, limits. Agents bring their own tools; company accounts they need come from VALOR as resources. |
| **Resources** | `resources/<id>.yaml`: a company account VALOR holds in its vault (a mailbox, a calendar, a CRM) and the actions it allows. The credential stays in the secret store. VALOR performs an owner-approved action itself (`approval.act`), or an agent asks through `act` under a grant that names the resource and action. Rehearsal never acts. |
| **Sources** | Read-only data VALOR fetches for agents through read-only tokens, with masked fields and budgets. |
| **Grants** | `grants.yaml`: default deny. Access is what both the agent and the initiator of the work allow. `act` on `resource:<id>#<action>` lends a company resource; read grants never imply it. |
| **Listeners** | Code-only filters on inbound events (no model). They start play runs or append to lists, with dedupe and rate limits. Outside content runs at low trust. |
| **Guards** | Workspace-wide rules checked at the moment an action is released (block, pause the play, alert). |
| **Corrections** | `corrections/*.yaml`: schema-checked, append-only, authenticated. Approve, rework, reject, answer, cancel, note, withdraw, including standing approvals and batch approvals with exceptions. |
| **Records** | `records/<type>/<id>.md`: versioned markdown + YAML, written only by code after validation. |
| **Evals** | `plays/<id>/evals/*.md`: cases replayed as prepare-only tasks; scores gate routing. |

The inbox is a query over open items, not a place: `valor inbox`.

## Draft, approve, go

An agent step with `approval:` runs in two phases. The agent drafts; the owner approves (one item, a batch, or a standing approval with limits); VALOR then releases a go-ahead in a paced slot (daily cap, time windows in the recipient's zone, freeze dates) after running guards. The agent acts with an idempotency key and reports evidence. Acting before the go-ahead is a breach on the agent's scorecard. Checks run in the phase they belong to: by default the draft gets the content checks and the report after acting gets the read-back and evidence checks; a check can say `phase: draft | act | both`, and an act-phase code check sees the approved draft, so it can prove that what was done is what was approved.

## Use it

```sh
npm install && npm run build
npx valor init my-workspace --owner me --playbooks ../valor-playbooks/outbound-email --deploy gcp && cd my-workspace
npx valor validate
npx valor doctor                   # what stands between this workspace and going live
npx valor goal new hiring --title "Hire a designer" --owner me --done-when "Offer accepted"
npx valor play run <play> --goal hiring --inputs '{"role":"designer"}'
npx valor tick --every 60          # or a cron / Cloud Scheduler job running `valor tick`
npx valor inbox
npx valor approve <id>             # or rework / reject / answer / cancel / note
npx valor trace <task id>
npx valor poll mailbox recent      # pull new rows from a source; each reaches the listeners once
npx valor mcp                      # owner tools over MCP; `valor mcp --agent <id>` for the agent contract
```

A new workspace starts in **rehearsal**: every play runs for real up to the go-ahead (agents draft, checks and guards
run, the owner approves), and no go-ahead is released, so nothing acts in the world. Going live is one reviewed line
in `valor.yaml` (`mode: live`) once `valor doctor` shows nothing left to do.

`valor --help` lists every command.

## Ports and the adapters in core

| Port | In core | Deployment adapters (separate) |
|---|---|---|
| Event store | memory, JSONL file (locked), Postgres (append-only trigger) | |
| Secrets | env, memory, file (one machine, owner-only), Google Secret Manager; file and Secret Manager are writable by `valor mailbox add` / `valor secret set` | |
| Objects | local folder, GCS | |
| Git | git CLI, none | |
| Mail transport | memory, outbox folder, Gmail (agent addresses only) | |
| Actuators (company resources) | fixture (records to a file), mailbox (SMTP send, filed in Sent over IMAP), Smartlead warmup, Gmail API send | Calendar, CRM, ... |
| Agent bindings | pull (MCP / API), email, fixture | |
| Connectors | fixture, JSON file, HTTP JSON, mailbox (IMAP, read-only), Gmail API (read-only), DNS (SPF, DKIM, DMARC, MX), Smartlead mailbox health | Drive, CRM, ... |
| Approval identity | git signature, local CLI (opt in), chat (via a verifier port) | |

The Google stack is the default reference deployment, and each piece is swappable. The Google adapters speak the
public REST APIs with `fetch`, so the core takes no Google SDK. A deployment profile (`VALOR_PROFILE=gcp` reads
`valor.gcp.yaml`) swaps adapters and the mailbox only; mode, owners and playbooks stay in `valor.yaml`.
[deploy/gcp](deploy/gcp/README.md) is the reference deployment: Cloud Scheduler runs a Cloud Run job that clones the
workspace, polls its sources, runs `valor tick` and pushes the records VALOR wrote. Its setup script prints every
command and changes nothing until it is run with `--apply`.

## Mailboxes

Every mailbox connects the same way, whoever hosts it: IMAP to read, SMTP to send, one password per mailbox in
VALOR's vault, and a provider preset for hosts and folders (`google`, `namecheap-private-email`, `zoho`, `fastmail`,
or `custom` with hosts). For Google that password is an app password; Google refuses the account password over
IMAP/SMTP.

```sh
valor mailbox add alex@example.com --provider namecheap-private-email --lane alex --name "Alex Rivera"
# asks for the password (hidden, or piped on stdin), stores it as secret://mailbox-alex, writes
# resources/mailbox-alex.yaml, adds the mailbox to sources/mailbox.yaml, then logs in to check it. Sends nothing.
valor mailbox test mailbox-alex
```

Passwords are the one exception to "tokens, not passwords": many providers offer nothing else, and one way for every
mailbox is worth more. They live only in the secret store, are read only by VALOR's adapters, and are never shown to
an agent. Never paste one into a chat. VALOR sends each approved email once: its Message-ID comes from the go-ahead's
key, VALOR looks for it in Sent before sending, and files the message in Sent when the provider does not.

## Layout

```
src/ledger      events, state, replay
src/engine      loop, plays, checks, approvals, pacing, guards, permissions, context, evals, learn, queries
src/agents      email and fixture bindings
src/adapters    event stores, secrets, objects, git
src/workspace   file schemas and layered loading
src/cli, src/mcp  the controls
test/           fixture agents and a sample workspace; no real data
```

## Tests

```sh
npm test        # vitest
npm run typecheck
```

See [docs/BUILD.md](docs/BUILD.md) for how this core maps to the implementation plan and what comes next.
