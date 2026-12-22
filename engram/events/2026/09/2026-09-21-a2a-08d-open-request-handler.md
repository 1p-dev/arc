> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A open endpoint: the request handler, the task id, and three traps (lane {08d}, 2026-09-21)

Lane `{08d}` took over `runtime/src/a2a/open/request-handler.ts` from a lane that died at a usage limit mid-edit, with 580 uncommitted lines that had never been compiled or run. This note is what a later session would otherwise re-derive. The design is an internal plan; the rulings are in the round's `LOG.md` and `lanes/08b-open-wire.md`.

## One parameter, three uses: how a plaintext capability reached the store without anything throwing

`streamA2aConversationReplies` (`runtime/src/a2a/transport/reply-stream.ts`) takes ONE `peerTaskId`. It puts it on every frame, it keys the store with it when it settles the task (`recordA2aTaskState`, an UPSERT on `a2aTaskKey(grantId, peerTaskId)`), and it logs it twice. On the paired route that is one value. On the open route the row is keyed by the SHA-256 of a server-issued id and the visitor holds the plaintext, so they are two values, and the inherited handler passed the plaintext on the reading that the generator used it "for the frames and nothing else".

Nothing threw. The upsert's `ON CONFLICT` never fired, because the real row is keyed by the digest, so it INSERTED a second `a2a_tasks` row whose `peer_task_id` was the plaintext. An open task id is `<conversation secret>.<task secret>`, 87 characters, which is a keyable segment, so that one column held both of a visitor's live capabilities in the clear. The true row stayed `working` for ever, so `tasks/get` never settled and a second `tasks/cancel` stopped the visitor's NEXT turn.

The fix touches no shared code: the generator is handed the digest, and the open handler rewrites `taskId` on each frame back to the plaintext by exact match (`framesForVisitor`). The context id needs no rewrite, because the generator reads `conversation.peerContextId` for frame content only, so a shallow copy of the conversation carries it.

The lesson is the round's own, again: a docstring is a claim about code. The inherited header's claim was half true, and the false half was the security-relevant one. Read the collaborator, not the comment about it. And test the ROWS: a doubled reply stream passes this defect; only the real one over the real store fails it.

## Why no storage scheme makes a leaked open task id harmless

`tasks/get`, `tasks/cancel` and `tasks/subscribe` carry a task id and nothing else, and `Task.contextId` is REQUIRED in the answer. So any conformant endpoint answers the conversation id to whoever presents the task id. Encrypting the conversation half under an instance key, which an earlier comment called a stronger property that was "available and not built", changes nothing a caller can observe. On this endpoint both ids are bearer capabilities: whoever holds a visitor's task id is that visitor. That is what "no Player One-specific requirement on the caller" costs, the coordinator accepted it, and the guidance for implementers is that both ids belong in the page's memory and never in a URL.

## Three instrument traps

- **A lazy import regex hides value edges from a per-statement classifier.** `(?:import|export)[\s\S]*?from "..."` lets `export type Foo = {...};` reach forward to a later `import { real } from "./x.js"` and reads the pair as ONE statement beginning `export type`. Classify that as type-only and a value edge disappears from a module-graph proof. An import clause never contains `;`, `=`, a quote or a parenthesis, and every declaration that can sit between two imports does, so exclude those from the middle of the pattern. `open/route-graph.test.ts` pins the classifier on known text before anything it measures.
- **Under a non-TTY run vitest's default reporter names no test file.** It prints totals only. A grep for "did my new file run" returns empty, which is not a pass. Use `--reporter=verbose` whenever a claim rests on a named case, or check the file count by arithmetic.
- **A first green on never-run tests is a prediction, not a proof.** The pin for the defect above had only ever been green. One mutation recreating the inherited line (baseline 16/16, mutant 4 failed, restore 16/16, target byte-identical) turned the defect from a reading into evidence, and found a consequence nobody had predicted.

## What the module-graph proof claims now

The open route reaches a handler that delivers, so "the closure contains neither `service.ts` nor `wire/envelope.ts`" is no longer true and cannot be: the ingress and the reply stream both reach them. The claim is: no module on the open REQUEST PATH imports either directly; by value import the path reaches them through exactly two named seams (the handler to the ingress, and to the reply stream); by `import type` there is exactly one further named edge. "Request path" is a checked narrowing: `open/lifecycle.ts` and `open/manage.ts` import `service.ts` directly for functions DEFINED there, they are the management side, and the test asserts both are absent from the route's closure.

## Current retrieval

- an internal note
