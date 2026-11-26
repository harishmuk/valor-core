---
id: write-note
override: true
version: 2
title: Write a note
steps:
  - id: write
    checks:
      - { id: no-shouting, kind: code, run: checks/no-shouting.mjs }
---
This layer forbids exclamation marks.
