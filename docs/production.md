# Running VALOR in production

VALOR core runs any workspace (goals, plays, skills, guards, evals) without code
written for it. This page covers how the core runs at scale and how to deploy it.

## How the runtime scales

| Concern | How it works |
|---|---|
| Several workers | Any number of worker processes tick one workspace. Writes to a workspace go one at a time, so entries commit in order. Each runtime write carries the history it was decided on (`expect`); if the run or task moved on since, the write is refused with a conflict and the worker backs off. A listener item starts at most one run. |
| Work queue | `work_queue` (derived, rebuilt from the entries at start-up) holds which runs and tasks need attention and when. Every entry about a run or task makes it due now, in the same transaction. Workers claim due subjects with `SKIP LOCKED` and a two-minute lease, then set when each next needs a look: a minute for running work, fifteen minutes for anything waiting on a person, or removed once closed. A worker that dies only delays its subjects until the lease runs out. |
| Start-up | Workers save a snapshot of the folded views every 5000 entries (`view_snapshots`). Start-up loads the latest one made by the same version of the views code and reads only the entries after it. |
| Resuming | Tasks get stable ids from their run, step and item, and steps create missing tasks on later ticks, so a crash part-way through a step loses nothing and never doubles anything. |
| Retries | An actor that errors ends its try at once. A step can set `tries_per_actor` (default 2) and `retry_backoff` (doubles each try, up to an hour); after that, the next actor, then a person. |
| Idempotency | Every brief carries `idempotencyKey`: one per attempt for agent work, and one per approved action across every try. HTTP services get it as the `Idempotency-Key` header and must not act twice on the same key. |
| Cost | Actors report cost when they hand in (`cost: { usd, tokens }`). A goal's `budget.per_run_usd` makes the next try wait for a person; `budget.per_day_usd` makes new tries wait for the next UTC day. |

## Intake

Any request starts a goal through `engine.startRequest`: with the goal's one `play`,
or planned on its own. The request's plan task sees its input and either picks one of
the goal's saved `plays` whose `applies_when` fits (checked by a model when one is set
up; the request then carries on as a run of that play, `continued_as`), or writes an
approach and the kinds of outside action it needs. With `plan_approval: new_actions`
(the default) a plan goes to the owner only when it has a kind of action no approved
plan for the goal had; `every` sends each one.

## Handing the result over

A goal's `delivered_by` names the action that hands its result over (`{ action,
params }`, say a message with `purpose: quote`). When a turn asks for it, VALOR first
runs the goal's `done_when` on the turn's result, all but checks marked
`after_delivery: true`. If they pass, the action goes to its guards and a person, and
`GET /v1/reviews` shows the checks. If not, it never reaches a person: the next turn
is told why. Other actions (a question to the buyer, a request to a supplier) go out
mid-work as usual.

- **Request API** (`VALOR_ROLE=api` or `all`), bearer token `VALOR_API_TOKEN`:
  - `POST /v1/requests` `{ goal, input?, documents?: [{ name, type?, content_base64 }], key? }`. The same `key` starts at most one run.
  - `GET /v1/runs/<id>`: status, what each step or turn produced, tasks, cost.
  - `GET /v1/documents/<id>`: a file that came in with a request. With the token, or with the signed, expiring link VALOR puts in an agent's brief (`documentLinks`; `serve` sets it from `VALOR_PUBLIC_URL`).
  - `GET /v1/reviews`, `POST /v1/tasks/<id>/decision`, `POST /v1/tasks/<id>/correction`: what waits on a person, and their answers.
  - `GET /v1/proposals`, `POST /v1/proposals/<id>/decision`: changes to plays and skills, with the corrections they came from.
  - `GET /v1/catalog`: what the workspace's agents and services can do.
  - `GET /v1/health`.
- **Mailbox**: a source with `connector: imap` (read-only: nothing is marked or moved) and a listener on it. Attachments are kept as documents; the listener maps message fields into the goal's input.

```yaml
# sources/inbox.yaml
id: inbox
connector: imap
config: { host: secret://INBOX_HOST, user: secret://INBOX_USER, password: secret://INBOX_PASSWORD }
queries:
  new: { mailbox: INBOX, since_days: 7 }

# listeners/requests-by-mail.yaml
id: requests-by-mail
source: inbox
query: new
every: 1m
dedupe_key: id
start:
  goal: firm-quote
  input_from_item: { from: from, subject: subject, text: text, documents: documents }
```

## Catalog

Agents and services say what they can do:

```yaml
id: freight-desk
kind: service
handles: []
can:
  - { name: freight-quote, description: LTL and FTL freight quotes in the US }
adapter: { type: http, url: https://freight.example/quote }
```

Goal-led turns are told the catalog and can hand an agent task to a capability by name.

## Evals from reviews

Every action a person approves, and every correction with an `after`, becomes an
eval case. In a play, the case judges the agent step the action's parameters came
from (`runEvals` includes these cases). Goal-led work (`runGoalEvals`) runs the
whole request in test mode (nothing is sent; actions no guard blocks count as taken)
until it hands the result over, then compares the goal's `evals.compare` fields as
values (action params by name, the result as `result.<path>`), its `evals.judge`
fields for meaning, and runs the goal's checks on the result.

## Learning from corrections

Corrections on a goal's requests reach the next ones at once: the plan and every turn
get them as `lessons` in their material. After `learn_after` corrections on requests
planned one by one, an agent drafts their lesson into a skill; it goes to the owner as
a proposal, and once approved it is written into the workspace and added to the
goal's skills.

## Deploying (Railway or any container host)

The core image (`Dockerfile`) is compiled TypeScript. A workspace image builds on it:

```dockerfile
FROM <registry>/valor-core
COPY . /workspace
```

Environment:

| Variable | What |
|---|---|
| `VALOR_DB_OWNER_URL` | Owner connection (migrations only) |
| `VALOR_DB_RUNTIME_URL` | Runtime connection: insert and read the ledger, nothing else |
| `VALOR_DB_RUNTIME_PASSWORD` | On a fresh database, `migrate` creates the runtime role with it |
| `VALOR_ROLE` | `worker`, `api` or `all` |
| `PORT` | API port, or a worker's health check |
| `VALOR_PUBLIC_URL` | How callers reach the API (for document links) |
| `VALOR_API_TOKEN` | Bearer token for the request API |
| `ANTHROPIC_API_KEY` | For Claude agents and the judge |

On Railway: one Postgres, one service with `VALOR_ROLE=api` (public domain), and one
or more with `VALOR_ROLE=worker`. `railway.json` runs `migrate` before each deploy and
checks `/v1/health`. Workers scale out by adding replicas.

Commands: `npm run build`, `node dist/cli/main.js migrate`, `node dist/cli/main.js serve`.
