---
name: memory-providers
parent: memory-router
description: "Memory kept by a provider other than this instance's own Memory Spaces: Fold (1p's cloud memory, fold spaces) and a Fold Community server the operator runs, added as memory accounts and connected to projects as Use or Use and update. The guide to the memory_accounts tool: adding an account from chat with the key from the Vault, the spaces it reaches with the level held and who pays, connecting them, a space connected once, using a paying account automatically on a card, a fold space's members through Fold, and migrating an instance space to Fold (memory-migration has the run). Load when the operator asks to add Fold or a Fold server, connect a fold space or a Fold project, why a connected memory was not searched, what leaves the instance, or what a memory account costs."
tags: [memory, memory-providers, memory-account, memory_accounts, fold, fold-cloud, fold-spaces, fold-space, fold-community, connect, connected-once, accounts, billing, only-when-you-pick-it, pay-per-use, card, vault, search, save, share, sharing, members, member, viewer, contributor, editor, admin, migrate, copy, copy-to-fold]
metadata:
  player-one:
    emoji: "\U0001F5C4"
    guides: [memory_accounts]
disable-model-invocation: true
---

# Memory providers

A memory provider is a service that keeps memory and searches it. Every search is one `context_search` across all of them; each provider saves its own way.

| Provider | What it is | Account | Bills | Saves from agents |
| --- | --- | --- | --- | --- |
| Chat index | This instance's own index of its chats | The instance's own, listed, never added | Included | No: chats are not saved by agents |
| Fold Community, bundled | This instance's Fold, which keeps its Memory Spaces with Engram | The instance's own | Included | Yes: `save_memory`, then the space's inbox |
| Fold Community, a server the operator runs | Its projects, searched and read | Added with the server's address and an API key | Free | No |
| Fold | 1p's cloud memory: fold spaces, kept in order by Fold's own sleep, shared with people and teams in Fold | Added with Fold's query address and a personal access token | Pay per use, paid by each space's owner | Not from Arc yet |

## Adding an account from chat

When the operator asks you to add Fold or a Fold server, do it with `memory_accounts`, which calls the same runtime methods as the Accounts page, rather than sending them there.

1. **The key.** Ask for it with a secret field in a form card (`user_prompt`), and use the reference it gives within half an hour. Never ask for the key in the chat or repeat it. `memory_accounts` refuses a raw key, and a Vault item that was not typed for this account, because adding it sends the key to the address you name. If the operator would rather type it themselves, the Accounts page's Add an account does the same.
2. **Add.** `memory_accounts action=add` with the provider, the address (Fold's query address, or the server's) and `credentialRef`; for Fold also its control address. Arc lists what the key reaches before it keeps anything: a wrong key keeps nothing, and the provider's own reason comes back. Report it as given. Only `fold_space_token_refused` or `fold_space_not_permitted` needs a new key: on `fold_unavailable` or `fold_space_busy`, try once more in a minute with the same `credentialRef`.
3. **What it reaches.** The answer lists each space: its name, the level the key holds (Viewer, Contributor, Editor, Admin), who pays for it (`payer: you` is the operator's organisation; no payer means Fold did not say), and `connectedHere` when something here already reaches it. Tell the operator what is there; do not connect everything by default.
4. **Connect** the spaces the operator names, to projects (their ids) or to every project, as `use` or `update` (update only where the provider takes saves and the level is Contributor or above; where the provider says levels and did not say this one, `update` is refused with `memory_level_unknown`, so connect it as `use`; in every project it also needs `confirmGlobalWrite: true`, which you pass only when the operator asked for it, since every agent can then save to it). Then `test` lists what the key reaches, the same test as on the Accounts page.
5. **The billing choice.** A paying account (Fold) starts as **only when you pick it**. When the operator wants it used without naming it each time, `memory_accounts action=use_automatically` with one sentence of why: the operator gets a card in this chat naming what it is then used for, how it bills and what leaves the instance, with Allow and Not now. Nothing changes until Allow, which writes exactly what the Accounts page's last step writes, and you are told the answer. Never move an account up any other way. Moving one down (`set_place place=when-picked`), disconnecting a memory or removing an account is yours to do; say that you did.

`memory_accounts` is the main agent's and the operator's own: a sandboxed agent is refused. For a repository or documents on a Fold server rather than a memory, use `fold_sources`.

## A space is connected once

A space's identity is its provider and the id the provider gave it, not the address someone typed. One space is reached here one way:

- Connecting a space from an account while a plain Fold source (or another account's memory) reaches it is refused, naming that source and the one step that removes it. If it is a plain source you or another agent made, take the step (`fold_sources action=delete`), then connect the space from the account. A source the operator made: ask them first.
- Making a plain Fold source for a space a memory account holds, or that an account's key reaches, is refused the same way: connect it from the account instead.
- An instance that already has both shows it on the memory's card (`doubledBy`, with the step). Search still shows each note once.

## Sharing a space

A space backed by Fold is shared in Fold, as Fold shares it: a grant gives a whole space to a person, a team or everyone in the organisation, as Viewer, Contributor, Editor or Admin, and the space's owner pays for what each does in it. It is usually done on the space's Members tab in Fold's web app. Arc builds no sharing of its own and keeps no list of members.

When the operator asks you to, `memory_accounts` calls Fold's own member operations with the account's key, by `source` (a connected memory) or `account` and `space`:

- `members` lists who holds the space and at what level.
- `set_member` with `person` (a 1p id), `email`, `team` or `organisation: true`, and a `level`. Giving a level, or raising one, waits for the operator's Allow on a card that says who pays; moving a level down happens at once. Say what you did.
- `remove_member` takes every grant a person or team holds away, at once; say that you did.

Fold checks that the account's holder is an Admin of the space, and says so when not; pass that on with the level the account holds. A person not yet in the operator's organisation is invited in 1p's console first, then given the level. A team or the whole organisation answers "not yet" until 1p can hold those grants: give people their levels one by one. Who may use a space on this instance stays Arc's own rule, which Fold's level only narrows.

## Migrating a space to Fold

A space on this instance is not switched to shared: a space that should be shared lives at Fold, and an existing one's files are copied into one there with `copy_plan`, `copy_start` (the operator's card) and `copy_status`. Load `memory-migration` for the whole run: the plan in plain words, the card, the end reported back into the chat, picking up a copy that stopped and using the new space in more projects.

## Accounts

Memory accounts are the **Memory** group at the bottom of the Accounts page (`/admin/accounts`), added with the page's Add an account dialog or **Add a memory provider** on the Memories page. Each has one use, **Memory**, and one switch:

- **Used automatically:** its memories are searched in every search of the projects they are connected to, and offered for saves.
- **Only when you pick it:** a search or a save reaches them only when it names them. A paying account starts here. This is the operator's choice about money: do not move it up for them, and say what it would count in searches when they ask.

The account's switch is the main control. Two spaces are used by themselves on an account still only when picked, and a connected memory's `use` says which holds: `migrated`, a space the operator migrated to Fold, whose card was its yes; and `paid-by-other`, a space someone else pays for, which cannot add to the operator's bill (Fold does not yet say this for a space shared with the operator, so such a space still waits for the switch). `account` means the account's switch; `when-picked` means it waits for a call to name it.

Removing an account disconnects its memories here. Nothing at the provider is deleted, and the key stays in the Vault. **Test** on an account lists what its key reaches, or the provider's refusal ("Fold refused the token ..."): the first thing to try when a connected memory stops answering.

**Connect again.** A full backup carries a connected memory with its account and its places (its projects, every project, how each project searches it), but not its index record, which belongs to the instance it came from. On the instance it is restored to, and for a memory whose account has gone, it is kept with its places and used by nothing: `action=list` gives it under `connectAgain`, with the step, and the Memories page shows it under **Connect again**. `action=connect` with its account and space, and no projects, connects it again with the places it had, which proves the space with the key here. If its account is not here, the operator adds the account first. `action=disconnect` with its id removes it and its places.

## Connected memories

A connected memory is a memory space like the instance's own: one registry holds every memory space by one id (`id` on its card and in `context_connections` inspect), with its account and what the account held on it. It shows on the Memories page in the one list with the instance's own Memory Spaces, labelled with its kind ("Fold", "Fold Community"), and opens a card saying where it is kept, the level this instance holds, who pays, why it is used and what leaves the instance. On a project's Knowledge page it is a Memory Space row, never a Fold source.

Its places are ordinary memory links, which other agents read through `context_connections` like any memory space's. **They are changed only by the operator, on the Memories and Knowledge pages, and by you through `memory_accounts`** (operator ruling, 2026-11-20), so that what a memory account reaches, and who may save to it, stays with whoever holds the account: `context_connections` refuses any agent's change to one (`connected_memory_owner_only`) and names this tool and the Memories page. `action=update` takes its id or its source id, and changes its projects, every project and its access, and, with `project`, that project's `searchMode` (`named`: searched only when a call names it, also when it is used in every project), `passOn` and `inheritedAccess`, the Knowledge page's own controls. Its Fold source is its provider's own record: `fold_sources` and a `source_ids` edge cannot change it.

## Searching

`context_search` searches connected memories with the Memory Spaces, under the same project rules. Each goes by the name its card, its hits and the search's lines show, `fold:<slug>` (its source id works too). A memory whose account is "only when you pick it" is listed as not searched, `only when you pick it`, under that name: when the operator or your brief asks for it, name it in `sources` and it is searched. What you name in `sources` comes first: its hits take the result places before anything else, and the rest (your own memory among them) fill what is left. Fold cannot bound a search by date, so a dated search lists fold spaces as not searched; search again without the dates when they matter. Read a hit as usual with its `fold:<slug>` reference.

## What leaves the instance

A memory kept outside the instance receives the words of every search made in the projects it is connected to, and the notes saved to it. Arc adds no other gate: the operator chose the provider. Keep out of it what should not leave, as you would for a public Memory Space.

## Saving

`save_memory` lists every place you may save, each under its memory system with how that system is saved to. A connected memory appears there only when it is connected as Use and update, its account is used automatically and its provider takes saves from Arc. A provider's tool reports its own failure (unreachable, over a limit); nothing is queued, so decide what to do next and tell the operator when it matters.
