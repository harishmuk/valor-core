---
id: write-note
version: 1
title: Write a note
inputs: { required: [topic] }
scope: { sources: [records], collections: [work] }
steps:
  - id: write
    kind: agent
    task_type: note
    title: "Note on {{inputs.topic}}"
    brief: "Write a short note on {{inputs.topic}}."
    done_when: "A note with a title and a body of at least 20 characters."
    skills: [write-note]
    checks:
      - { id: length, kind: code, run: checks/length.mjs }
    output: { kind: record, type: note, schema: schemas/note.json }
---
Write the note from the context you are given. Keep it short.
