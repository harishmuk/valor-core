---
id: campaign
version: 1
title: Message a list
inputs: { required: [recipients] }
steps:
  - id: each
    kind: children
    play: send-message
    for_each: inputs.recipients
    inputs: { account: "{{inputs.account}}", tz: "{{inputs.tz}}" }
    wait: all
    on_child_failed: tell-owner
  - id: tell-owner
    kind: approval
    ask: "Some messages failed: {{failed_children}}. Continue?"
---
