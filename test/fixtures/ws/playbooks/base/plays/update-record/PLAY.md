---
id: update-record
version: 1
title: Update a record in the owning system
inputs: { required: [item] }
scope: { sources: [records] }
steps:
  - id: update
    kind: agent
    task_type: record-update
    brief: "Update {{inputs.item}} in the owning system with your own tools, then return a pointer."
    done_when: "The item reads back as updated."
    output: { kind: pointer, system: records, read_back: { source: records, query: get_item, params: { id: "{{pointer.id}}" } } }
    checks:
      - { id: read-back, kind: read_back }
      - { id: updated, kind: code, run: checks/updated.mjs }
---
