# VALOR core

Verified Agent Ledger of Outcomes and Refinements: an implementation of the
VALOR core. An agent never decides its own work is done; evidence from the
real world does.

The core is use-case agnostic. It names no industry, no agent and no play.
Company layers and customer workspaces are separate repos of definition
files (see `valor-example-company` and `valor-example-customer`).

## The three parts, in code

| Part | Piece | Where |
| --- | --- | --- |
| Ledger | History: one append-only `entries` table in Postgres. The runtime's role can insert and read; a trigger refuses UPDATE, DELETE and TRUNCATE for every role | `src/ledger/db.ts` |
| Ledger | Gatekeeper: the only way to write an entry. It checks the entry's shape and whether this writer may write it, then appends, in one transaction. Refusals are recorded as `write.refused` | `src/ledger/gatekeeper.ts` |
| Ledger | Views: current state, rebuilt from entries; never edited directly | `src/ledger/views.ts` |
| Ledger | Definitions: goals, plays, skills, guards, access, agents, resources, listeners, eval cases, context; files in git, loaded in layers (core → company → customer) | `src/defs/` |
| Ledger | Resources: each system the work uses (`resources/<name>.yaml`): how to connect and the only reads allowed; credentials by name only. Older definitions that say `sources/` and `source:` still load | `src/defs/loader.ts` |
| Runtime | Loop: assigns, chases, retries, reassigns with a handoff note, escalates | `src/runtime/engine.ts` |
| Runtime | Verifier: done checks against the real resource, action checks (exactly what was approved, once), breach detection, outcome checks | `src/runtime/verifier.ts`, `src/checks/` |
| Runtime | Guards: starter guards (money out, outside messages, publish, delete need approval); layers add or tighten; loosening needs the owner | `src/defs/starter.ts`, `src/runtime/guards.ts` |
| Runtime | Compiler: known steps and checks only, required fields, chase and give-up timers, no guard that blocks every go-ahead | `src/compiler/compile.ts` |
| Runtime | Record writer: `record.written` entries plus readable copies committed to the workspace repo; entities matched on stable keys | `src/runtime/records.ts` |
| Runtime | Evals and replay: test mode, hidden references, replay of a version over history | `src/runtime/evals.ts` |
| Runtime | Changes: copy and own, company updates with per-change bring-in, check → replay → approve | `src/runtime/changes.ts` |
| Runtime | Learn: corrections become eval cases and proposed changes that must score better | `src/runtime/learn.ts` |
| Runtime | Planner: goals without a play; plan, approve, review first runs, save as a play | `src/runtime/planner.ts` |
| Runtime | Adapters: MCP (agents pull), Claude Managed Agents (one session per attempt), HTTP (services), local (test agents), resources (file, Mailpit, HTTP, FHIR) | `src/adapters/` |
| Runtime | UI and CLI: inbox, runs, task trace, live ledger page, plays, updates, scorecards; `valor` | `src/ui/`, `src/cli/` |
| Vault | Credentials as `secret://name`, from `~/.valor/secrets.env` (outside every repo); the ledger and runtime refer to them only by name | `src/util/vault.ts` |

## The agent contract (MCP)

An agent connects to `http://127.0.0.1:7071/mcp` with `Authorization: Bearer <its token>` and gets three tools:

| Tool | What it does |
| --- | --- |
| `next_task` | The brief for its next piece of work: title, instructions (skill), input, item, what done means, any go-ahead, any handoff |
| `add_note` | A progress note, or a need |
| `submit` | Its result. VALOR checks it against the real resource |

It cannot verify, approve or close anything: the gatekeeper refuses those
writes from an actor. A service (an HTTP API with no judgment) joins the same
way through the HTTP adapter; a person through the inbox.

## Claude Managed Agents

An agent definition with `adapter: { type: managed, model: claude-sonnet-5-5 }`
runs on Claude Managed Agents. For each attempt VALOR starts a session with the
brief as the first message (including the context pack: resource queries the
step names under `context`). The agent hands in by calling one custom tool,
`submit_result`; that becomes the agent's submission, and the verifier checks
it like any other. A chase is a message into the same session. Needs
`ANTHROPIC_API_KEY` in the vault. Run the live test with
`VALOR_LIVE=1 node --import tsx --test test/07-managed.test.ts`.

## Run it

```sh
./scripts/setup-local.sh     # Mailpit, Postgres roles and databases, vault file, packages, tables
pnpm test                    # 28 tests: each build step's "done when" (the live Managed Agents test runs with VALOR_LIVE=1)
./bin/valor.mjs run ../valor-example-customer --test-agents
# UI   http://127.0.0.1:7070   (Inbox, Runs, Ledger, Plays, Updates, Agents)
# MCP  http://127.0.0.1:7071/mcp
```

Other commands: `valor compile <ws>`, `start <ws> <goal> --as <person> --set key=value`,
`approve <ws> <task> --as <person> [--reject]`, `log <ws> [subject]`, `rebuild <ws>`,
`eval <ws> <play> [--actor agent:x]`, `replay <ws> <play>`, `copy <ws> <play>`,
`update <ws> <play> [--propose]`, `check <ws> <proposal>`, `approve-change <ws> <proposal> --as <person>`,
`learn <ws>`, `plan <ws> <goal> --as <person>`.

`--test-agents[=behaviour]` adds a scripted agent (good, quiet, false-finish,
inventor, early-send, self-grader) so a workspace runs end to end with no
outside agent. `ANTHROPIC_API_KEY` in the vault turns on rubric checks and Managed Agents.

## Tests

`pnpm test` runs against the `valor_test` database and Mailpit, on throwaway
copies of the example repos. They cover: rebuilds, edits refused by the
database, self-grading refused; layered loading and compile errors; a full
run (shortlist, drafts, approval, send, exact-send check, record, outcomes);
a quiet agent chased then replaced; a false finish, an invented supplier and
an early send each caught; an MCP agent and an HTTP service on the same
contract; a listener starting each new item once, even after a restart; resource, compute and wait steps; a pointer output read back from an outside system; the UI driving a run with the ledger streaming live; evals with
hidden references; a change gated on evals and replay; copy and own with one
company change brought in and one left out; Learn; and a goal with no play
becoming a play.

## Licence

Apache License 2.0. See `LICENSE`.
