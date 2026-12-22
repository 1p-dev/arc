# The Memories page is one list of memory spaces, and the Add an account dialog has a spaces step (2026-11-17)

UI lane for memory-space-providers, section 09 (the Memories page) and section 08 "From the UI" (the spaces step). Frank, 17 Nov: "memory page can show them in one list of memory spaces with labels, but they are managed differently ofc - we just dont need multiple lists (we can have filter by tag things or whatever)".

## What it is

- `ui/src/pages/Memories.tsx` builds one list (`ui/src/lib/memory-spaces-list.ts`, pure) from this instance's Memory Spaces and `memory_accounts.list` `memories[]`. Each entry carries a kind chip (`SpaceKindChip`): a connected memory's is its `providerName`; an instance space's is the `providerName` of the own account whose `declares.serves` includes "notes" (null until the runtime has said, and then the chip is left out, never a word the page makes up). Kind and tag filters (`MemorySpaceFilters`) count what choosing each option would leave, with the other filters applied; a connected memory has no tags or audience, so Internal, Public and a tag drop it.
- A connected memory opens its card in a sheet (`ConnectedMemorySheet`): where kept, owner, account and host, level held (`held.levelLabel`), who pays (only for a provider that bills; "Your organisation pays", else "Paid by the space's owner"), Use or Use and update, why used (`use`), projects, and one warning per `doubledBy` entry with the runtime's step as given. No link into Fold's web app: Fold gives no address yet.
- `ui/src/lib/memory-providers.ts` no longer tests a provider id: `selfRun` decides "your server at <host>". `ui/src/test/memory-provider-names.guard.test.ts` fails when `ui/src` outside `gateway/memoryAccountsApi.ts` spells `"fold-cloud"`, `"fold-community"` or `"instance-index"` in code (the runtime's own is `provider-names.guard.test.ts`). `MemoryAccountsSection` now reads `declares.serves` instead of the instance-index id.
- The spaces step (`MemorySpacesStep`) sits between the key and the last step: spaces from the `memory_accounts.add` answer, tick, projects or every project, Use or Use and update (open only where the provider takes saves and the level is Contributor or above, `lib/memory-space-level.ts`, pinned to the runtime's `space-facts.ts` by `memory-space-level.parity.test.ts`), one `memory_accounts.connect` per ticked space, a refusal on its row while the rest go on, Skip connects nothing, an account that reaches nothing goes straight to the last step.
- One runtime field was added so the step could show the runtime's own words: `memory_accounts.add` and `.spaces` give each `connectedHere` entry a `refusal`, the message `memory_space_already_connected` answers with. The UI shows it as it is for a source that is not a memory from an account.

## Traps

- A Tabs list is `overflow-x-auto`, so a `::before` touch reach on a trigger is clipped to the list: the kind tabs stay at their 32 to 36px height like the audience pills above them (both rows would need one sweep to reach 44px). A pseudo-element reach works on a chip or a Select trigger outside a scroller.
- `connectedHere` has no `step`: the first version of the step wrote its own refusal sentence, and the independent review caught it as UI wording the runtime owns.
- Picking a space held below Contributor after choosing Use and update left the radio checked while disabled, and connect sent "update": the access sent is `updateReason(...) ? "use" : access` now.
- A filter value that nothing carries any more (the last Fold memory disconnected) is reset in render, or it comes back by itself when another is connected.

## Screenshots and how to take them

`ui/dev-cards/gallery-project-lists.html?page=memories&accounts=on` is the real page over a fake gateway with accounts, Memory Spaces with tags and three connected memories; `gallery-memory-spaces-step.html` is the step in the dialog's own frame. `node dev-cards/gallery-memory-spaces.shoot.mjs <vite url> <out>` takes light and dark at 1280 and 390 on a touch device, and prints overflow, the kind chips and tabs on screen and touch targets under 44px. On a runner start vite with `VITE_NO_HTTPS=1 npx vite --port 3434 --strictPort --host 127.0.0.1 & VP=$!` and `kill $VP`: `pkill -f "vite --port 3434"` matched the shell's own command line and killed the run (rc=143). The first load of a gallery page can make vite reload (ERR_ABORTED); the script retries once. The page scrolls inside itself, so a whole-page phone shot is the viewport made tall (2600px), not `fullPage`. The shots of this lane are in `.local/arc-build/memory-ui-shots/` on the dev machine.

## Left

Copy to Fold (brief 3) needs the `memory_accounts.copy_*` gateway methods first. The Members and page links into Fold's web app wait for Fold to give an address. The project search field in the spaces step is the shared shell field at 32px on a phone.
