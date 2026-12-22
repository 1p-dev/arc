---
date: 2026-11-14
kind: decision
tags: [arc, skills, arc-manager, arc-hand-down, arc-worker, arc-common, harness, manager_respond, teammate_send, oc_subagents, beside, identity, peer-id]
topic: Arc managers keep their staff told who else is on what, harnesses included, and the working identity proposed for harnesses
---

# Arc: who else is on what, harnesses included (2026-11-14)

Frank's decision of 2026-11-12, "Workers work together like an office" (an internal plan), written into Arc's skills with no runtime code.

- **The skills.** `arc-manager` has a point of its own: keep your staff told who else is on what, just enough to reach each other and not clash, never the detail. `arc-hand-down` names harnesses, by label, in the brief's Context, adds "Keep them told as the work moves" (a line to those a task near theirs touches when it starts, ends or changes course), and its Starting-an-agent tick now includes telling those the new work touches. `arc-worker` has "You have colleagues"; `arc-common` says a harness is messaged by its label and its answer comes back; `arc-new-team`'s team file names harnesses; `arc-coding` says a harness can start a message only to its manager. Pinned in `platform-tests/unit/arc-skill-routes.test.ts`.
- **No helper was needed.** `oc_subagents({ action: "list", below: 1 })` already lists who below a manager is on what, harness sessions included (kind `acp` in `session-subtree.ts`), and `beside: true` gives a worker its siblings.
- **The harness asymmetry.** Anyone can reach a harness with `teammate_send` to its label, and its turn's reply is relayed to the sender (`startAcpTeammateReplyRelay`). A harness can start a message only to its starter (`manager_respond`), so a manager passes on what it needs from siblings.
- **Harness identity, proposed for Frank:** a key-connected harness is `mcp:<key id>` (`mcpHarnessPeerId`) plus the key's display name, stable across its sessions and through a reissue (`apikeys.reissue` keeps id, name and contact). A harness session Player One starts is `mcp:<session key>` per session, so across sessions an arc names it by its label. One identity across keys and machines is left to the machines list.
