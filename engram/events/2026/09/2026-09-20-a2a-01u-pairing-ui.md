> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A section 01: the minimal pairing UI, where it lives and what the contract could not tell it

Round `.local/orchestration/2026-09-20-a2a-sharing/`, lane `{01u}`, branch `lane/a2a-sharing`. Built against the contract `{01}` froze at `6b3ca1fda`, with the RPC layer mocked from the contract types: the runtime handlers did not exist when this was written, so nothing here has run against a real peer.

## Where the page went, and why that was already decided

Admin > Security > Connections, at `/admin/connections`, one row below Devices.

The placement was not a free choice. `A2A_TOOL_HUMAN_ONLY_REFUSAL` in `runtime/src/a2a/contract.ts` tells an agent to send its operator to "Connections in Player One", and all three card texts in `runtime/src/a2a/pairing/notices.ts` say "Open Connections". The runtime had already named the page, so the UI's job was to make that sentence true rather than to pick a name. Security is also where the nearest existing surface lives: Devices is the same shape -- a pending-requests block above a list of approved things, with approve, turn down and revoke -- and the page is built from it.

Instance-wide, so it ignores the project scope. A pairing is between two installations and outlives any project a shared agent is later organised into.

## What the UI had to be told, because it cannot ask

Three facts drove nearly every decision.

**A code is asked for, never listed.** `a2a.pair.code` is the only result carrying one and `a2a.pair.approve` the only params, and both are refused to anything that is not an authenticated person. So the page calls them directly, there is no wrapper an agent-facing path could reach, and the code request is made on a button press rather than on a list refresh, so a code is not sitting in memory behind a page nobody is looking at.

**An empty box is a wrong code.** The schema takes `code` as a plain string on purpose. The page sends the box as it stands, empty included, because the runtime decides what an attempt costs and a local guard would answer differently from it. There is a test on exactly this, because "disable the button when the field is empty" is the obvious thing a later change will do.

**The runtime speaks, the UI renders.** The UI has no i18n framework; the house mechanism is that the runtime's `error.message` is shown verbatim and nothing branches on its words. The refusal test uses a Norwegian message for that reason: a page that recognised "expired" would pass a test written in English and fail every operator who is not.

## The refusal an operator actually sees is a machine token

The biggest gap, and the one found only after `{01}`'s handlers landed mid-lane. Every `a2a.*` handler answers a failure with the service's own `reason` passed straight into the error message: `invalid_code`, `too_many_attempts`, `peer_refused: <detail>`, `no_origin`. Those are machine tokens. The person who hits them is standing at the approve box with a code being read down the phone to them, and `invalid_code` is not a sentence in any language.

The UI now words them, in `ui/src/lib/a2a-refusals.ts`, keyed on the TOKEN and never on the prose around it -- that is the distinction the never-gate-on-English rule turns on, and it is the same shape as the contract's own `reason: "grant_revoked"` on an imported row. An unrecognised token falls through verbatim, so a refusal added later is ugly rather than swallowed.

It is a stopgap with a defined end, and the file says so. The fix belongs at the other end: a structured reason on the error (`error.details.reason`) plus an operator sentence the runtime owns. Then the UI file is deleted rather than translated. Until then the tokens are a second copy of a runtime vocabulary with nothing pinning the two together.

## What the contract could not answer

Four more gaps, all worked around honestly, all worth closing before section 04 builds the full page.

- **`dispatchable: false` has no reason for the case that is universally true today.** `reason` is `grant_revoked | grant_pending`, and until section 02 lands nothing can dispatch to a peer at all, which is neither. The UI writes that third sentence itself (`importedUnavailableReason` in `ui/src/lib/a2a-connections.ts`). One more enum value, something like `remote_dispatch_unavailable`, would put the fact back with its owner.
- **There is no attempt LIMIT on the wire.** A pending request carries `attempts` (how many have been spent) with no ceiling, so the page can say "1 wrong try so far" and cannot say "two left", which is the half a person deciding whether to ask for the code again actually wants.
- **`cardUrl` is optional on a publication row.** The URL comes back required from `a2a.publish`, but after a reload the list may carry a publication with no link and the operator has nothing to send. The page says so plainly rather than inventing one.
- **`a2a.imported.remove` has no handler.** It is in the contract and `{01}`'s own parity test lists it as not yet implemented, so the Remove button on the Connections page is the one control with nothing behind it: pressing it today gets an unknown-method error. Left in place deliberately, because the handler is `{01}`'s to land on the same branch before this merges, and flagged to the coordinator rather than hidden and forgotten.
- **No parity pin for the UI's copy of the wire vocabulary.** `ui/src/lib/a2a-connections.ts` restates the fifteen method names, the grant states and the row shapes, because the UI cannot import runtime code. The precedent for this is `runtime/src/canon/agent-execution-kind.ui-parity.test.ts`, which loads the UI module by computed path and fails when the two lists drift. The A2A copy has no such pin yet; it belongs beside `runtime/src/a2a/contract.ts`, and only someone editing runtime files can add it. One pin should cover all three copies: the method names, the grant states, and the refusal tokens above.

## The two smaller things worth keeping

**A new system-entry type needs no `message-converter.ts` change.** The converter reads the typed meta generically (`readSystemEntryMeta`) and `SystemMessage.tsx` hands anything carrying `system` to `SystemNoticeCard`, which returns `null` for a type it does not know. A new chat card is one branch in `cards.tsx` and its component, and nothing else. The plan's shared-registrar list names both files for the A2A work; only one of them is really needed.

**`executionKind` was already plumbed into the UI roster and nothing read it.** `{01}` landed it on `AgentEntry` in `ui/src/monitors/agents.ts` in chunk A, with the canon parity pin. The badge, the picker row and the detail page's hidden tabs are the first consumers. Recognising a shared agent by its kind rather than by an `a2a:` id prefix is the whole point: the prefix is a naming convention and the kind is a decision the runtime made and sent.

## What a shared agent's page does not offer

Model, effort, tools, files and memory are set by the instance that hosts the agent. Each of them lives wholly inside one detail tab, so `remoteAgentControlPolicy` in `ui/src/lib/agent-detail-policy.ts` hides Skills, Workspace, Task and Advanced and states the reason once above the tab strip -- hidden with a sentence, not hidden quietly, which is the `ui-design` rule about "where did my control go". Info and Projects stay, because a shared agent can be organised into local projects and membership grants it no local resource access.

## What a real browser found that the doubles could not

The page was driven through two full-boot instances by `ui/e2e/a2a-pairing.spec.ts`, and the journey itself worked first time: publish on alpha, paste on beta, read the code out, a wrong code refused in words, the right code approved, the claim, the imported agent in beta's roster with the badge. Three things only the live run could have told us.

**A shared component had no accessible name, and every unit test passed.** `AgentPicker`'s trigger computed its label as `value ?? placeholder`. An unset picker holds `""`, not `undefined`, so the nullish coalescing kept the empty string: the button rendered with no visible text and, because the same value is its `aria-label`, no accessible name at all. Playwright could not find it by role, which is exactly what a screen-reader user would have experienced. `||` fixes it and there is now a case in `agent-picker.test.tsx`. Every existing test passed through this because they all pass a value or a trigger of their own.

**A provider-less instance never reaches any page.** `onboard.status` answers `hasCredentials: false` on a fresh home and `OnboardingGate` replaces EVERY route with the connect-a-provider screen, so a browser sent to `/admin/connections` lands on provider setup. Any browser check of any page needs the instance to have a provider first. The harness gives each one a local `ollama` endpoint, which `onboard-status.ts` counts because a keyless local provider is genuinely runnable, so no fake credential goes on disk.

**An external config write races the runtime's own, and loses silently.** Patching `1p.json` from outside the process worked on one instance and vanished on the other: the runtime later wrote its config from an in-memory copy that predated the patch. The gate then failed on the NEXT navigation rather than the first, which is how it presented -- a page that worked once and not twice. The harness now asks the runtime through `config.patch` (with `config.get`'s hash and `acknowledged_skills_loaded`), which is the process that owns the file. Anyone scripting a test instance should read this before writing its config.

**How a browser is authenticated against a test instance.** Mint a bootstrap token from `POST /__jobs__/device-bootstrap/issue` with the shared token (single use, 600 s) and seed it into `oc:gateway` as `bootstrapToken`. The shared token itself is refused: `ui/src/gateway/client.ts` presents a device token or a bootstrap token and nothing else. Pairing with a bootstrap token is auto-approved, so no operator has to approve anything.

## Not done, and not verifiable from here

The live check above covers the journey. What it does not cover: a peer that goes away mid-pairing, a code that expires while the page is open, two requests at once, and anything at all about dispatch, which cannot exist until section 02.

No `ui-*` skill describes this page, and the lane was told not to edit runtime files, so two guidance edits are outstanding for whoever owns them: a `ui-assistant-sitemap` row for `/admin/connections`, and a line in `ui-agents` about the shared-agent badge on the gallery. The page's own inline `defineAssist` is in place and says plainly that reading or entering a code is refused to every agent.

## Current retrieval

- an internal note
- an internal note
