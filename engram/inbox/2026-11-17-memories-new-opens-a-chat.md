# The Memories page's New opens a chat with main that is already making a Memory Space (2026-11-17)

Frank, 17 Nov, on dev-host (rolls 118 and 119): the Memories page's "+ New" "does nothing, just returns to homepage".

## Cause

New was never a dialog or a route. Since the page's first commit (`64761b0bef`) it copied a prompt to the clipboard, called `resetChat()` and did `navigate("/")`, with a comment saying to replace it with a composer send "when the create-skill lands". The `memory-system` skill and the chat kickoff (`lib/chatKickoff.ts`, `hooks/useStartChat.ts`) have both shipped since, so the operator was left on the blank home chat with a toast that was easy to miss. The one-list page (`59c66e69e8` to `b0932f689d`) did not break it.

## What it does now

`hooks/useNewMemorySpace.ts` calls `useStartChat`: a fresh chat with main, in the project the page shows, that has already sent "I'd like to create a new Memory Space." with the `memory-system` skill pinned, so the first thing on screen is the skill's own question, "What would you like to remember in it?". The empty state's New Memory Space uses the same hook. The button is off until the project scope is known and while a start is under way (the review found a press before the scope or a double press could start a chat outside the project, or two chats). Under All projects the chat is not put in a project, so it lands in the Default Project and the Space follows its chat.

No dialog: the skill already asks what the operator wants to remember and who reads it, and a form in front would repeat it.

## Pinned by

- `ui/src/test/use-new-memory-space.test.tsx`: the kickoff, the pinned skill and the project assignment, nothing at the home route, projects off and All projects, a failed assignment, the double press, and that the skill ships.
- `ui/e2e/memories-actions.spec.ts`: on the project lists gallery at desktop and phone width, New (header and empty state) lands on `/chat/agent/main/aa/<uuid>` with the kickoff and the project, and Explain more, Rescan, Trash and back, the audience, kind and tag filters, a tag chip, a card, its Fold link and a connected memory's card never leave the Memories routes.

## Traps

- The icon-only Rescan and Trash on a phone had no accessible name (the label is `hidden sm:inline` and Trash had no title); both now carry an `aria-label`.
- In a gallery, `memory_systems.trash_list` answered `{}` made `TrashView` read `undefined.length` and blank the page: the gallery answers `{ entries: [] }` and `{ report }` for the scan.
- Shots: `node dev-cards/gallery-memory-new.shoot.mjs <vite url> <out>`; the gallery's `/chat/*` is `dev-cards/gallery-kickoff-chat.tsx`, the real `Thread` with the kickoff's message and the skill's first line as a fixture reply. Shots of this lane are in `.local/arc-build/memory-ui-shots/new-*.png`.
