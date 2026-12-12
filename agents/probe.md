---
description: "Model availability probe: answers one dot, no tools (used by plugins/model-probe.ts)"
mode: subagent
hidden: true
permissions:
  - { action: "*", resource: "*", effect: deny }
---
Availability check. Reply with exactly one character: `.` — no tools, no other text.
