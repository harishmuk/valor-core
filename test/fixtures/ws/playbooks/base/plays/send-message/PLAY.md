---
id: send-message
version: 1
title: Send one message
inputs: { required: [recipient] }
steps:
  - id: draft
    kind: agent
    task_type: message
    title: "Message to {{inputs.recipient}}"
    brief: "Draft a message to {{inputs.recipient}}, then send it from your own mailbox after the go-ahead."
    done_when: "The approved message was sent, proven from the sent folder."
    skills: [write-message]
    requires_acts_as: [mailbox]
    approval: { action: "send message to {{inputs.recipient}}", idempotency_key: "msg-{{inputs.recipient}}", paced: true }
    output: { kind: record, type: message }
  - id: reply
    kind: wait_event
    event: reply
    match: { to: "{{inputs.recipient}}" }
    timeout: 14d
standing_approvals:
  - { id: follow-ups, step: draft, description: "Send drafts that pass checks without a separate approval" }
pacing:
  key: "{{inputs.account}}"
  daily_cap: 2
  windows: [{ days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00" }]
  tz: "{{inputs.tz}}"
  freeze: [{ from: "2026-12-24", to: "2027-01-04" }]
guards: [suppression]
outcome: { kind: reply, source: records, query: replies, params: { to: "{{inputs.recipient}}" }, window: 14d, every: 1d }
---
