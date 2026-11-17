---
name: memory-migration
parent: memory-providers
description: "Migrating one of this instance's Memory Spaces to another memory provider (Fold) with memory_accounts, end to end: the plan in plain words, the operator's card, following the copy, its end reported in this chat, picking up a copy that stopped, and using the new space in the original's other projects. Load when the operator asks to move, migrate, copy or share a Memory Space in Fold, or when the Memories page's Copy to button opened this chat."
tags: [memory, memory-space, migrate, migration, move, copy, copy-to-fold, fold, fold-spaces, share, memory_accounts, card]
metadata:
  player-one:
    emoji: "\U0001F4E6"
    tools: [memory_accounts]
disable-model-invocation: true
---

# Migrating a Memory Space

A Memory Space on this instance is not switched to another provider: its files are copied into a space there, and that space is connected here in its place. Copying is all Arc does. The provider files and keeps the notes afterwards (Fold's sleep files them), and the original is never changed. One tool runs the whole of it, `memory_accounts`, in the page's three steps: `copy_plan`, `copy_start` and `copy_status`.

The operator reads plain words. Name the space by its title, the provider by its name and the counts as numbers; keep slugs, ids, codes and field names out of what you say.

## The run

1. **The space and the account.** The space is its slug (the Copy to button's message names its title and slug). The account is one whose provider takes a copy (`declares.copiesIn` in `action=list`). With none, offer to add one first, as the memory-providers skill says, and carry on once it is in. With more than one, ask which.
2. **The plan.** `copy_plan` sends nothing. Say in a few lines how many files leave and their size, with stored secrets masked in each; what stays behind and why (`left`: usually the recall index, Engram's notes file and the space's own settings, which Fold keeps its own way); where it lands (`target`: a new space named from the Readme, the space an unfinished copy was filling, or one the operator named); and what the provider counts for it, in quantities and never money (Fold counts indexing each file now, and searches and saves afterwards). Ask where the new space is used: the original's projects by default (`memory_system_get` lists them), or every project.
   - Into a space that already exists: one of the account's spaces (`action=spaces`) held at Contributor or above. A space something else already reaches here is refused with the step that clears it; pass that on.
3. **The card.** `copy_start` with the space, the account, the target when one was named, `projects` (ids) or `everyProject: true`, and one sentence of reason. The operator gets a card in this chat naming the files, their size, what leaves and where it goes, with Allow and Not now. **Rule:** a copy starts only on that card, never any other way, because sending the operator's memory out of the instance is their yes to give.
4. **While it runs.** You are told the card's answer. After Allow, say it is under way. Its end comes back into this chat as a turn of its own, so do not poll or wait for it: a turn spent waiting is a turn the operator cannot use. When they ask how it goes, `copy_status` says what was sent, skipped as already there, received and refused.
5. **The end.** Say how many files arrived with the same bytes, any the provider refused with its reason as given, and that the new space is connected and used by itself in the projects chosen (the card was its yes). Then offer to **use it there too**: the original's other projects that the new space does not reach yet, with `action=update` on the new memory's source and those projects. Nothing switches unasked. Retiring the original is the operator's call: mention it once. Saving into a space at Fold is not open to agents yet, so an agent's primary memory stays where it is.

## When it stops

- **Failed** (the provider's reason) or **interrupted** (the instance restarted while it ran): say so in a line and offer to pick it up. `copy_start` again picks up in the space it was filling, on a new card that names that space; files already there are counted as skipped, not sent twice. `fresh: true` makes a new space instead, for example when the one it was filling is gone, or is refused because something else here now reaches it.
- A second start while one runs is refused with how far the first has got.
- Done with files missing (received below the total): name the refused files and why. The new space is connected anyway; once the files are fixed, a copy into the same space (its `target`) sends only what is not there.

The space's page on the Memories page shows its latest copy in a line, and its Copy to button opens a chat with you like this one.
