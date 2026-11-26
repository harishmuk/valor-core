---
id: reviewed-note
version: 1
title: Note checked by a peer
steps:
  - id: write
    kind: agent
    task_type: note
    brief: "Write a note on {{inputs.topic}}."
    done_when: "A note a peer agrees is clear."
    verify: { mode: peer }
---
