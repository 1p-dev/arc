> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A files: the order hold, the public link's link rewrite, the two-instance journey, and the wrap-up (2026-09-21)

Lanes `{xferw5}`, `{xferw6}` (cut by a usage limit before it built anything) and `{xferw7}` of the A2A sharing round. Read with `engram/events/2026/09/2026-09-21-a2a-xferw-transfer-adapter-ports-and-set-notices.md` (the ports and the set notices) and the note on the assembly, the notice author, offers both ways and the attach path from the same day.

## What exists now

- **The order hold.** A person's message crosses with its files as parts, and the receiving chat is told by typed `a2a-transfer` entries. The session-input queue takes a message at once and writes its row when its turn STARTS, so an entry appended straight away landed ABOVE its message. `transport/server-handler.ts` now names the delivered turn on the artifact notice (`deliveredMessageKey`, the ingress's own correlation key; absent for files with no words and for an artifact on a reply stream). The adapter hands it to the notice queue BEFORE it accepts a new set, and the queue holds that set's first entry until the row is in the transcript: one queue per set, five second bound, 100 ms poll, unref'd timers. `sessions/transcript-idempotency.ts` owns the question "is this client's message in the transcript tail yet?" (`findClientMessageInTranscriptTail`), on the user row or on the mid-turn message. Seen working between two real instances.
- **A public link never shows a link that only works on the host.** `open/request-handler.ts` `framesForVisitor` rewrites every `workspace://` link, before the envelope strip, to the plain file name said as `(not sent)`. The rewrite has ONE owner, `a2a/files/workspace-links-crossing.ts`, a pure-text leaf shared with the paired route, over `workspaces/media-reference-grammar.ts` (moved verbatim out of `media-references.ts`, which re-exports it). Wording on both routes: a labelled link is `label (name)` or `label (name, not sent)`, a bare link is `name` or `name (not sent)`. One parenthesis, never two.
- **The journey.** `runtime/test/a2a/file-transfer-journey.e2e.test.ts`: a folder out, files with no words, a file back, a public link refusing files. Green twice in a row as a whole file (4 of 4, about 540 s each). It was never green while it also carried two restart cases (0 of 4 whole-file runs).
- **Skills.** `agent-sharing` has a "Files" section; `remote-agent-writing` no longer forbids the one `workspace://` link that sends a file.

## Traps, each paid for

- **Two instances on one machine need the two-instance test switch on BOTH.** `a2a/two-instance-test-mode.ts` is true only with the harness provider AND `PLAYER_ONE_A2A_TEST_REPLY_WATCH_DEADLINE_MS`. Without it the component refuses an `http://127.0.0.1` origin (`no_public_address` at offer, `invalid_offer` at accept). `startPairedConversation` takes `requesterEnv` for this.
- **Boot registers an agent's own workspace row only for a config entry that names a `workspace`.** A fixture agent without one has no `kind: "agent"` row and a public link's test cannot upload a file for it.
- **A SIGSTOP freeze is not a proof of "in the middle".** The restart cases froze the OTHER instance and re-read rows at once, which cannot tell a stalled transfer from a fast one; the test logged neither signal; and a gateway's GRACEFUL shutdown finished a 384 MB loopback download four seconds after SIGTERM, in the old process, so the new process had nothing to resume and correctly never said `recovered`. The cases were deleted. If this is ever rebuilt: SIGKILL the instance, read the DEAD instance's database, and fail BY NAME when the set had already finished.
- **A gateway killed by a signal keeps `exitCode === null` for ever**, and a group signal never sets `killed`. Wait on the PORT closing, never on the child's handle.
- **Date every finding against the test's own timeline before calling it a product defect.** `{xferw5}` came one message from reporting a component defect built from rows its own SIGSTOP had produced. Every red in four journey runs was the instrument's.
- **`test/` is outside `runtime/tsconfig.json`, so `tsgo` never sees a fixture's type errors.** A throwaway tsconfig that includes the e2e file and `src/**/*.d.ts` does. `spawnGateway` cast a child with an ignored stdin to `ChildProcessWithoutNullStreams` (TS2352); it is now typed `GatewayChild = ChildProcessByStdio<null, Readable, Readable>`.
- **oxlint was owed on parked work and found two real errors** (`unicorn/no-useless-spread` on `Promise.all([...map.values()])`, `no-base-to-string` on an `unknown`). Parked work is not linted work.
- **A public-link refusal can be over-determined in a fixture.** With the `@open` refusal mutated out of `resolveA2aTransferConversation`, the adapter's public-link tests stayed green because their `@open` grant has no peer row and the resolver refuses at `!peer`. The pin "in its own right" is the resolver's own test, which FORGES a peer row with the reserved id. Read a green-under-mutation before calling it an alarm, and say which refusal actually answered.

## Proved, and not

- Proved between two real instances, twice: the four user paths.
- Seen red once each: eight authorisation mutations (the `@open` refusal, the grant-usable check, `mayServe` to any peer, `mayServe`'s catch, the context-active check, `accept` trusting the caller, the per-peer cap, the open route saying a file was sent).
- NOT proved between two real instances: a restart in the middle of a set. It rests on the component's own SIGKILL test (`src/instance-transfer/restart.test.ts`), `instance-transfer-adapter.test.ts` (the boot `touch()`) and `transfer-notice.set.test.ts` (`recovered`).
- NOT proved: a browser driving the attach path; any live instance.

## What was removed, and what was not

- REMOVED, one commit each with its tests: the reaper of the old path and its two calls in `infra/db-maintenance/maintenance-pass.ts`; the per-file path whole (`files/inbound-transfer`, `outbound-offer`, `grant-service`, `download`, `download-reference`, `manifest`, `http/content-route`, `store/content-grants`, the `a2a_` dispatch in `agents/tools/serve-file.ts`, `concurrentFileTransfers` in `transport/grant-budget.ts`, the `shared_file` arm of `projection/public.ts`, `test/a2a/content-transfer.e2e.test.ts`); the storage port's own two second re-measure throttle (the component bounds repeated revalidation itself: 4 MiB AND two seconds).
- Why the reaper could go: no production code ever wrote a content grant or a per-file partial, and `a2a-inbound` was named only by the old downloader. Check that kind of claim by import census AND by the directory name before deleting a sweeper.
- NOT removed, dead, in dependency order: the chat-message receipt (`files/receipt-sender.ts`, `receipt-inbound.ts`, `wire/receipt.ts`, `answerReceipt` and `A2A_RECEIPT_EFFECT_STATE_KEY` in `transport/server-handler.ts`, the `receipt` input of `a2aPeerLimiterVerdict` in `http/protocol-route.ts`, the envelope's receipt member, `A2aOutboundMessage.receipt`); then the per-file door of `files/transfer-notice.ts` with `store/file-transfers.ts` (its last caller is `receipt-inbound.ts`); then `a2aDownloadCaps` moved beside `transfer-authority.ts` and the rest of `transfer-contract.ts`; `wire/file-metadata.ts` is deferred by the coordinator. The receipt removal edits the paired route's limiter verdict, which is security code with mutation pins of its own: it needs the full-care treatment, not a tidy-up.
- **Skill text is pinned in `platform-tests/unit/`, not beside the skill.** `a2a-sharing-skill.test.ts` and `remote-agent-writing-skill.test.ts` assert exact sentences of `agent-sharing` and `remote-agent-writing`. A search of `runtime/` and `plugin/` for a skill's name does not find them. Search `platform-tests/` before editing any bundled skill.
- A `heavy.sh --take` bug once counted a free slot twice, so two two-instance runs overlapped for thirty seconds. A green run stands; a red on a timeout in such a window is void, not a red.

## Current retrieval

- an internal note
- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
