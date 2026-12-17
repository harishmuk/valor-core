# The play file format

A play is one file, `plays/<id>/PLAY.md`. It is the repeatable way to reach a
goal: its steps, the rules that decide, who signs, and how VALOR checks each
step and the result. VALOR loads it, checks its shape, and compiles it before
it can run. The exact shape is in `src/defs/schemas.ts`; this page explains it.

Most people never write this file by hand: a screen or an agent writes it, and
people review it. This page is for the people who open it.

## Layout

```
---
# ---- In plain words (written by VALOR from the definition below; edits here are lost) ----
# ...the play in plain words...
# ---- End of plain words ----
id: vendor-rfq
version: 1
title: Vendor shortlist and request for quote
inputs: ...
steps: ...
outcomes: ...
first_runs_reviewed: 3
---
Notes for people, in any form. VALOR does not run this part.
```

- **The plain-words block** is written by VALOR from the definition each time
  it writes the file (`valor summarize <layer dir>` rewrites it for files
  written by hand). It is a reading aid: VALOR ignores it when it loads the
  file, so edits there are lost.
- **The definition**, between the `---` lines, is YAML. This is what runs.
- **The notes** after the closing `---` are for people.

## Top level

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | yes | Lower case, digits, `-` and `_`. The folder name. |
| `version` | yes | A whole number. Each approved change raises it. |
| `title` | yes | What people see. |
| `inputs` | no | What a run starts with: `name: { type, required, default, description }`. Types: `string`, `number`, `boolean`, `list`. |
| `steps` | yes | One or more steps, run in order (below). |
| `outcomes` | no | The real-world results VALOR checks after the steps (below). |
| `first_runs_reviewed` | no | How many runs a person reviews before the play runs on its own. Default 0. |
| `origin`, `left_out` | no | Written by VALOR on a copy: which layer's play it came from, and which of that layer's later changes this copy chose not to take. |

## Every step

| Field | Meaning |
| --- | --- |
| `id` | Unique in the play. Later steps refer to it. |
| `title` | What people see. Templates are allowed. |
| `kind` | `agent_task`, `action`, `call_source`, `compute`, `wait` or `inbox`. |
| `foreach` | Run once per item of an earlier step's output (`draft`, or a path such as `shortlist.suppliers`). |
| `when` | Run only if a condition holds, otherwise the step is recorded as skipped: `{ value: "{{steps.recommend.action}}", is: order }`. A list means all must hold. |

**Templates.** `{{name}}` reads a run input, `{{steps.<id>.<field>}}` an
earlier step's output, `{{item.<field>}}` the current `foreach` item. A step
may only read steps before it; the compiler checks this.

**Comparisons**, used by `when` and by tables: a plain value (equal to), or an
object with any of `equals`, `not_equals`, `in`, `not_in`, `gt`, `gte`, `lt`,
`lte`, `exists`.

**Waiting on an actor.** A step that waits on an agent, a person or a service
(`agent_task`, `action`, `inbox`) needs `chase_after` (when to remind) and
`give_up_after` (when to hand it to the next actor or a person). Durations are
like `10m`, `2h`, `3d`.

## The step kinds

### `agent_task`: work for an agent

```yaml
- id: shortlist
  kind: agent_task
  title: Shortlist {{shortlist_size}} {{category}} suppliers in {{region}}
  skill: supplier-research          # how to do it, in skills/<name>/SKILL.md
  context:                          # what VALOR reads (read-only) and hands over
    - { source: erp, query: vendors, params: { category: "{{category}}" } }
  output: { type: record, record_type: supplier-shortlist, fields: [suppliers] }
  done_checks:                      # VALOR runs these; the agent's word is not enough
    - { check: count, path: suppliers, min: 3 }
    - { check: matches_source, path: suppliers, source: erp, query: vendor, key: id }
  chase_after: 10m
  give_up_after: 30m
```

`actor` (`agent`, `service`, `person`, `any`) limits who may take it.
`output.type` is `record` (VALOR files it), `draft` (to be approved and sent)
or `pointer` (a record the actor made elsewhere). At least one done check is
required.

### `action`: a change in the world

```yaml
- id: send
  kind: action
  foreach: draft
  title: Send the request for quote to {{item.to}}
  action: message.send
  params_from: draft                # the approved draft is the action's params
  verify: { check: sent_exactly, source: mail, query: sent }
  actor: agent
  chase_after: 10m
  give_up_after: 30m
```

Guards (in `guards/`) decide whether the action is blocked, needs a person's
approval, or may go ahead. Whoever does it, VALOR then confirms exactly that
action happened, with `verify`: `sent_exactly` for messages, `read_back` for
records.

### `call_source`: read a system

```yaml
- id: patient
  kind: call_source
  title: Read the patient record
  source: ehr
  query: patient
  params: { id: "{{patient_id}}" }
```

Sources and their queries are defined in `sources/`. VALOR's access is
read-only.

### `compute`: work things out

`fn` is `select`, `count`, `merge` or `decide`. `decide` reads a table:

```yaml
- id: recommend
  kind: compute
  fn: decide
  title: Apply the guideline table
  facts:
    largest: { from: "{{steps.extract.findings}}", max: size_mm }
    count:   { from: "{{steps.extract.findings}}", count: true }
  table:
    - { when: { count: 0 }, result: { action: none, followup: No finding reported } }
    - { when: { largest: { gte: 8 } }, result: { action: order, order: CT chest, due_within: 90d } }
    - { default: true, result: { action: review, followup: A person decides } }
  on_gap: agent
```

A fact is a value, or a summary of a list: `max`, `min`, `count`, or `any`
(an item matching conditions). Rows are read in order and the first that
matches wins; its `result` becomes the step's output. The `default` row, if
there is one, must be last. Without one, a case no row covers goes to an agent
(`on_gap: agent`, the default) or to a person (`on_gap: person`).

### `wait`: wait for time or an event

```yaml
- { id: cool-off, kind: wait, title: Wait two days, for: time, duration: 2d }
- { id: reply, kind: wait, title: Wait for a reply, for: event, source: mail, query: replies, params: { from: "{{item.to}}" }, timeout: 5d }
```

### `inbox`: a task for a person

```yaml
- id: call-patient
  kind: inbox
  title: "Call the patient to book the visit: {{steps.patient.0.name}}"
  role: navigator
  when: { value: "{{steps.recommend.action}}", is: refer }
  chase_after: 1d
  give_up_after: 3d
```

The steps after an inbox step wait until the person marks it done.

## Checks

Done checks, `verify` and outcomes name checks from the core's list:

| Check | What it confirms |
| --- | --- |
| `count` | A list has at least `min` (or at most `max`) items. |
| `unique` | No two items share a `key`. |
| `required_fields` | Each item (or the output) has these `fields`. |
| `equals`, `each_equals` | A field, or every item's field, has a given value. |
| `contains`, `excludes` | A text field mentions all of, or none of, some words. |
| `matches_source` | Each item matches a record in a source, by `key`. |
| `quote_in_source` | A quoted sentence is word for word in the source text, and holds the values it claims. |
| `read_back` | A record the action made is in the system, as approved. |
| `sent_exactly` | Exactly the approved message went out, once. |
| `rubric` | A model grades against written criteria (needs a model). |

## Outcomes

```yaml
outcomes:
  - id: reply_received
    after_step: send
    within: 5d                       # or read from a step: "{{steps.recommend.due_within}}"
    grace: 1d
    source: mail
    query: replies
    params: { from: "{{item.to}}" }
    foreach_item: true
    on_miss: { inbox: "No reply from {{item.to}}: follow up or drop" }
```

After the step, VALOR keeps checking the source until the window ends. Met:
the outcome is recorded. Missed: a person gets the `on_miss` task.

## What the compiler refuses

A play does not go live unless it compiles. Among the checks: step ids are
unique; `foreach`, `when`, `params_from` and facts only read earlier steps;
every skill, source, query and check named exists; agent tasks have done
checks and both timers; an action's `verify` is `sent_exactly` or `read_back`;
a guard does not block every run of an action; a table's default row is last
and its rows only read its own facts; an outcome's step, source and query
exist. Run `valor compile <workspace>` to see the full list for a workspace.
