# Copy to Fold on a Memory Space's page (2026-11-17)

UI lane for memory-space-providers, brief 3 (plan section 07 "Migrating a space to Fold", section 09; an internal task). The runtime half is `memory_accounts.copy_plan`, `copy_start` and `copy_status` (72dd23624d..1fad46763b).

## What it is

- `ui/src/components/memory-providers/copy/` holds it. `CopySpaceAction` is the button in the header actions of an instance Memory Space's page (`MemoryDetailContent` in `ui/src/pages/Memories.tsx`, beside Remove). It is named `Copy to <providerName>` from the first account (or, with none added, the first listed provider) whose `declares.copiesIn` is true: no provider id or name is decided in the UI, and the guard test still passes. With no account that takes a copy it opens the Add an account dialog on its Memory group and, when `onAdded` fires and the refreshed list has such an account, opens the copy dialog by itself. When nothing at all takes a copy it renders nothing.
- `CopySpaceDialog` is the Add an account dialog's frame (`FRAME_DESKTOP`, `FRAME_PHONE`, the `--add-account-gutter` var) with its own `CopyPane` (title and close, scrolling body, foot). It reads `copy_status` once on opening, then: `running` shows progress; `interrupted`, `failed` and `done` show their ending with Start again or Copy again; no copy (or a Start again) reads `copy_plan` and shows `CopyPlanView`. Progress is polled every 2.5 s through `useVisiblePolling` only while the copy runs and the tab is visible. A new open mounts everything afresh (Radix mounts the content on open).
- The plan (`CopyPlanView`): what leaves (files, size via `formatDecimalBytes`, secrets masked), what stays behind (`left`, each with its reason), where it goes (`memoryKeptAt` of the account), what the provider counts (`copyCountsLine` over `declares.meters`: quantities and the provider's own units, never money), a radio for the target, and Used in (`ProjectChoices` from the Connect a memory sheet), defaulting to the original's projects read with `context_connections.entity_projects`. The target rule is pinned in `copyTargetFor` (`lib/memory-copy.ts`): `resume` passes `plan.target.space`, `existing` passes the picked space, `new` passes no `target` key at all. A space held below Contributor cannot be picked (`copyIntoReason`).
- The end (`CopyProgressView`): done says "Connected and used automatically", how many files the provider holds, refused files with the provider's reasons, what stayed behind, and that the original is unchanged with a link to its Projects tab. If the original is used in projects the new space does not reach (`uncoveredProjects`) one button, "Use it there too", calls `memory_accounts.update_connection` with the union, on the click only. The page never retires the original or switches a project by itself. Failed shows `copy.error` as given; interrupted says "Interrupted. Start again to pick up where it stopped."
- `lib/memory-copy.ts` holds the words and rules. `COPY_METER_WORDS` is a copy of the runtime's `METER_WORDS` (`runtime/src/memory-providers/accounts/requests.ts`), pinned by `memory-copy.parity.test.ts`.
- Skills: `ui-memories` describes the action and the dialog; `memory-providers` says the operator can start the same copy from the page. No tags or description changed, so no skills index rebuild.

## What the independent review found (Opus, read-only) and what was done

- A space another source or account reaches would be refused by `connectMemory` only at the end of the copy, after every file had gone; a space this account already connects is silently reconnected with exactly the copy's projects and `access: "update"`. The picker now refuses the first with the runtime's own `connectedHere[].refusal` and notes the second (`copyIntoNotes`). Still open on the runtime: `copy_start` could check twins before any file goes.
- A done copy whose `received` is below `total` read as full success; it is now a warning, and the bar counts refused files with the sent ones.
- The end's offer filtered nothing by known projects (a stale link would show a raw id and fail with `project_not_found`); it does now.
- "Copying only adds files" was wrong for an existing space: the provider writes a file whole, so a file at the same path is replaced. The words say so.
- The plan's two-column query sat on the container itself and never applied; the grid is now inside its container.

## Open on the runtime (for the coordinator, not this lane)

- `sent` counts files written in this run, so a copy that picks up or fills a space that holds most of the files reads "10 of 100 files sent" and finishes with the bar at 10% before it jumps to done. The runtime would need a count of files checked or skipped to show the true share.
- A file the provider refuses is listed with the provider's code (`too-large`, `unsupported-type`), not a sentence (`fold-cloud/copy-in.ts` returns `error.code`). The UI shows `why` as given; the provider module should word it.

## Traps

- `copy_status` has no provider name. The dialog takes it from the account the copy went to (`allAccounts`, from `memory_accounts.list`), and says "the provider" if that account has since gone.
- `sent` counts files sent in this run, so a copy that picks up reads below `total` while it runs; the end line uses `received`, counted after the copy.
- Two defaults that are not state: the new space's projects are derived (`picked ?? defaults`), not synced from the original's projects in an effect. A test whose `useProject` mock returns a fresh array each render looped on the effect version.
- `useGateway()` in a mocked test returns a new object each call: the account's spaces and the status are read through a ref, as `ConnectMemorySheet` does.

## Screenshots and how to take them

`ui/dev-cards/gallery-memory-copy.html?copy=plan|running|done|failed|interrupted` is the real Memories page at one space's route over a fake gateway (`advance=1` makes a running copy move on by itself). `node dev-cards/gallery-memory-copy.shoot.mjs <vite url> <out>` clicks the action and shoots page-action, plan, plan-lower, plan-existing, running, done, failed, interrupted and plan-resume, light and dark, at 1280 and 390, and prints overflow, whether the body scrolls and touch targets under 44px. The shots of this lane are `copy-*.png` in `.local/arc-build/memory-ui-shots/` on the dev machine. Start vite on a runner as the Memories lane's note says (`kill $VP`, never `pkill -f`).

## Left

Live check on the next roll: copy a real space to a Fold account, watch the progress, close and reopen mid-copy, restart the gateway during a copy and see it read interrupted, then Start again and see it pick up in the same Fold space.
