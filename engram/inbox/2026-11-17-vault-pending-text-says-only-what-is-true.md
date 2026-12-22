---
date: 2026-11-17
kind: event
tags: [vault, access_request, pending_operator_approval, VAULT_REQUEST_PENDING_TEXT, vault-approval, approval-entries, session-input, defer, session lane, resume, oc_vault, process inspection, vault-use, flowdown-compiler-credentials]
topic: A pending Vault request says only that it waits, the chat resumes and the agent need not poll; and how the decision reaches a chat mid-turn or idle
---

# A pending Vault request says only what is true (2026-11-17)

Frank, 17 Nov, in the design of an arc's Vault access: the old result told the agent "Approval is pending. End this turn cleanly." Nothing in the runtime ends the turn; it was an instruction written to stop polling, and an agent with other work should be free to do it. On a first draft that said "carry on, end your turn, do not ask again": "you dont need to suggest to end your turn", "This can all be lost", "Say just 'you do not need to poll'". The task is an internal plan.

## The text

One sentence, `VAULT_REQUEST_PENDING_TEXT` in `runtime/src/vault/approval-entries.ts`, used by both places an agent reads a pending request: the `next` of the `oc_vault` `access_request` and `request` results, and the `requested` `vault-approval` chat entry.

- **New:** "The request is waiting for the operator in Player One. Player One resumes this chat when it is decided. You do not need to poll."
- **Old result (`VAULT_PENDING_NEXT`, deleted from `oc-vault-tool.prompts.ts`):** "Approval is pending. End this turn cleanly. The request is waiting for the operator in Player One, in this chat and in their notifications. Do not describe where it appears on screen: you cannot see their screen, the layout differs by channel, and the request is not rendered at all outside Player One. Player One resumes this chat when it is approved or denied, so do not poll access_request_status, do not submit the request again, and do not ask the person to repeat the task. The callback reaches the chat that asked most recently: if you requested this same item from another chat, that chat is not resumed and can check access_request_status for the outcome."
- **Old entry:** "Approval is pending. End your turn cleanly. This chat resumes when it is decided, so do not poll and do not re-send this same request for this item. Do not tell the person where the request appears on screen -- you cannot see it, and outside Player One there is nothing rendered to point at."
- **Skills:** `vault-use` step 5 and `flowdown-compiler-credentials` say the same sentence in prose. The `vault-use` process-inspection paragraph and the exec refusal (`PROCESS_INSPECTION_REFUSAL`) keep only what is true there, that the request waits and the chat is NOT resumed (capability requests have no callback), and lost "so tell the person and run the command again once it is granted". `shakedown-data` row 0924.1 quotes a substring that is still in the refusal.
- **The tool description** never carried an end-turn instruction; nothing changed there. Nothing else in `runtime/src`, `runtime/assets`, `docs`, `dev-skills` or `ui/src` told an agent to end its turn on a pending request (swept for the old phrases, `access_request_status`, `pending_operator_approval`, and the Arc skills).
- The resolved texts ("The grant is live. Use the item, finish the work that needed it...", "Do not re-raise this same request...") are post-decision and stay.

## How the decision reaches the chat (the resume finding)

It is NOT lost mid-turn, and it is not doubled. Traced through the real code, then pinned in `runtime/src/vault/approval-entries.resume.test.ts`:

- The `requested` entry is written by `appendSystemEntryInSessionLane`, which queues on the chat's session lane behind the running turn. It is not steered into the turn.
- The decision is `emitVaultApprovalResolved`: `steerMode: "defer"`, so `session-input/service.ts` skips `trySteer` and starts a turn of its own (`runTurn`, which waits on the same session lane as `runEmbeddedPiAgent`). Lane order is FIFO, so a decision made while the agent is still in its turn runs once, right after that turn, after the `requested` entry. An idle chat gets it at once.
- Never twice: `VaultStore.approveAccessRequest` is a compare-and-set on `pending`, and the delivery's idempotency key is `vault-approval:<requestId>:resolved:<sessionKey>`; the test delivers it twice and one turn runs. The queue row is durable, so a gateway restart keeps the decision.
- The pending text was written for an agent that ends its turn, but the mechanism never needed that. Only the wording changed; no code path changed.

The test uses the real Vault service and store, the real session-input queue and delivery service and the real command lanes. Standing in: the two emitters (copied from `server.impl.ts`) and `runTurn` (it waits on the session lane, as the real one does). So the wiring in `server.impl.ts` itself (`appendPassive` uses the in-lane append, `deliverTurn` passes `steerMode`) is verified by reading, not pinned by a test: swapping `appendPassive` to a steering passive-entry call would not fail it. Extracting the emitter factory from `server.impl.ts` to test it with spies is the fix if that ever matters.

`oc-vault-tool.pending.test.ts` pins the tool result: `next` is the sentence and mentions no turn, card, screen position or repeat.

## Edges left as they are

- **Two chats, same item.** A deduplicated identical request from the same agent in a second chat overwrites the stored session key (`setAccessRequestSessionKey`, "latest chat wins"), so only the later chat is resumed and the earlier one is not warned, since the two-chat caveat is gone from the text on Frank's ruling. Fixing it would mean storing every asking chat (a schema change) and delivering to each; the per-session idempotency key already allows that. The earlier chat can still read `access_request_status`.
- **An agent that carried on and finished** is still woken with "finish the work that needed it". It will see the work is done in its own transcript; the wording was not changed because the task is the pending text only.

## Live check on dev-host (not yet run)

On Pip: ask it to request access to an item it does not hold and then do some slow work (a long exec or several web fetches) so its turn stays busy; approve the request in the Vault mid-turn. Expect: the result of `access_request` carries only the one sentence; the `requested` entry appears when the turn ends and a `vault-approval` "approved" turn follows it exactly once, after which Pip uses the item. Then repeat with a chat that has ended its turn: the approval wakes it.
