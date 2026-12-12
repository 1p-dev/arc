---
name: memory-providers
parent: memory-router
description: "Memory kept by a provider other than this instance's own Memory Spaces: Fold (1p's cloud memory, fold spaces) and a Fold Community server the operator runs, added as memory accounts and connected to projects as Use or Use and update. The guide to the memory_accounts tool: adding an account from chat with the key from the Vault, the spaces it reaches with the level held and who pays, connecting them, a space connected once, using a paying account automatically on a card, a fold space's members through Fold, and migrating an instance space to Fold (memory-migration has the run). Load when the operator asks to add Fold or a Fold server, connect a fold space or a Fold project, why a connected memory was not searched, what leaves the instance, or what a memory account costs."
tags: [memory, memory-providers, memory-account, memory_accounts, repository-space, fold, fold-cloud, fold-spaces, fold-space, fold-community, connect, connected-once, accounts, billing, only-when-you-pick-it, pay-per-use, card, vault, search, save, share, sharing, members, member, viewer, contributor, editor, admin, migrate, copy, copy-to-fold]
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
| A repository space | A project there that indexes a git repository | That server's account | Free | Yes: its writers push notes, by `repository-memory` |
| Fold | 1p's cloud memory: fold spaces, kept in order by Fold's own sleep, shared with people and teams in Fold | Added with Fold's query address and a personal access token | Pay per use, paid by each space's owner | Not from Arc yet |

## Adding an account from chat

When the operator asks you to add Fold or a Fold server, do it with `memory_accounts`, which calls the same runtime methods as the Memory Accounts page, rather than sending them there.

1. **The key.** Ask for it with a secret field in a form card (`user_prompt`) and use the reference within half an hour; never ask for it in the chat. A raw key, or a Vault item not typed for this account, is refused, since adding sends the key to the address you name.
2. **Add.** `memory_accounts action=add` with the provider, the address (Fold's query address, or the server's) and `credentialRef`; for Fold also its control address. A wrong key keeps nothing; report the provider's reason as given. Only `fold_space_token_refused` or `fold_space_not_permitted` needs a new key: on `fold_unavailable` or `fold_space_busy`, try once more in a minute with the same `credentialRef`.
3. **What it reaches.** The answer lists each space: its name, the level the key holds (Viewer, Contributor, Editor, Admin), who pays for it (`payer: you` is the operator's organisation; no payer means Fold did not say), the `repository` a Fold Community project indexes, and `connectedHere` when something here already reaches it. Tell the operator what is there; do not connect everything by default.
4. **Connect** the spaces the operator names, to projects (their ids) or to every project, as `use` or `update` (update only for a repository space or where the provider takes saves and says the level is Contributor or above; in every project it also needs `confirmGlobalWrite: true`, passed only when the operator asked for it, since every agent can then save to it). Then `test` lists what the key reaches.
5. **The billing choice.** A paying account (Fold) starts as **only when you pick it**. When the operator wants it used without naming it, `action=use_automatically` with one sentence of why puts a card in this chat (what it is used for, how it bills, what leaves the instance); nothing changes until Allow. Never move an account up any other way. Moving one down (`set_place place=when-picked`), disconnecting or removing is yours to do; say that you did.

`memory_accounts` is the main agent's and the operator's own: a sandboxed agent is refused. A repository or documents only searched, never saved to, can stay a plain Fold source (`fold_sources`).

## Repository spaces

A Fold Community project that indexes a git repository connects as a **repository space** (`kind: repository`, with its `repository`: owner, repo, branch). Arc never makes, renames or deletes its Fold project, and Engram never sleeps it: its writers keep it in order. It joins each project searched only when named, since a repository would crowd every search, so name it in `sources` when it matters; a project is switched on its Knowledge page, or with `action=update`, `project` and `searchMode: auto` when asked. As `update`, `save_memory` names its repository and branch: file the note with `repository-memory`. After its repository is renamed or moved on GitHub, update its Fold project's owner/repo, then `action=connect` with the same account and space and nothing else: only a connect refreshes the owner/repo that `context_search` `repos` matches, and listing the spaces again does not.

## A space is connected once

A space's identity is its provider and the id the provider gave it, not the address someone typed. One space is reached here one way:

- Connecting a space from an account while a plain Fold source (or another account's memory) reaches it is refused, naming that source and the one step that removes it. If it is a plain source you or another agent made, take the step (`fold_sources action=delete`), then connect the space from the account. A source the operator made: ask them first.
- Making a plain Fold source for a space a memory account holds, or that an account's key reaches, is refused the same way: connect it from the account instead.
- An instance that already has both shows it on the memory's card (`doubledBy`, with the step). Search still shows each note once.

## Sharing a space

A space backed by Fold is shared in Fold: a grant gives a whole space to a person, a team or the whole organisation at a level, and the space's owner pays for what each does in it. It is usually done on the space's Members tab in Fold's web app; Arc keeps no list of members.

When the operator asks you to, `memory_accounts` calls Fold's own member operations with the account's key, by `source` (a connected memory) or `account` and `space`:

- `members` lists who holds the space and at what level.
- `set_member` with `person` (a 1p id), `email`, `team` or `organisation: true`, and a `level`. Giving a level, or raising one, waits for the operator's Allow on a card that says who pays; moving a level down happens at once. Say what you did.
- `remove_member` takes every grant a person or team holds away, at once; say that you did.

Fold refuses unless the account's holder is the space's Admin; pass that on with the level held. A person outside the organisation is invited in 1p's console first. A team or the whole organisation answers "not yet" until 1p can hold those grants: give people levels one by one. Who may use a space here stays Arc's rule, which Fold's level only narrows.

## Migrating a space to Fold

A space on this instance is not switched to shared: a space that should be shared lives at Fold, and an existing one's files are copied into one there with `copy_plan`, `copy_start` (the operator's card) and `copy_status`. Load `memory-migration` for the whole run.

## Accounts

Memory accounts live on **Memory Accounts** (`/admin/memory/accounts`), added there or with **Add a memory provider** on the Memories page. Each has one use, **Memory**, and one switch:

- **Used automatically:** its memories are searched in every search of the projects they are connected to, and offered for saves.
- **Only when you pick it:** a search or a save reaches them only when it names them. A paying account starts here, the operator's choice about money.

The account's switch is the main control. A connected memory's `use` says what holds: `account` (the switch), `when-picked` (it waits for a call to name it), `migrated` (a space the operator migrated to Fold, whose card was its yes) or `paid-by-other` (someone else pays).

Removing an account disconnects its memories here. Nothing at the provider is deleted, and the key stays in the Vault. **Test** on an account lists what its key reaches, or the provider's refusal: try it first when a connected memory stops answering.

**Connect again.** A full backup carries a connected memory's account and places, not its index record. Restored, or with its account gone, it keeps its places and is used by nothing (`connectAgain` in `action=list`, with its step). `action=connect` with its account and space and no projects brings it back with those places (a gone account is added again first). `action=disconnect` with its id removes it.

## Connected memories

A connected memory is a memory space like the instance's own, with one registry id (`id` on its card and in `context_connections` inspect). On the Memories page it sits in the one list with its kind ("Fold", "Fold Community"); its card says where it is kept, the level held, who pays, why it is used and what leaves the instance. On a project's Knowledge page it is a Memory Space row, never a Fold source.

**Its title** is its provider's unless one is set here: `action=update` with `source` and `title` renames any memory space (the instance's own by slug: its README's first heading), as its card's rename does; `""` or null goes back.

Its places are memory links. **Only the operator (Memories and Knowledge pages) and you, through `memory_accounts`, change them**, so what an account reaches stays with its holder: `context_connections` refuses other agents (`connected_memory_owner_only`). `action=update` (its id or source id) changes its projects, every project and access, and, with `project`, that project's `searchMode` (`named`: only when named), `passOn` and `inheritedAccess`. Its Fold source is its provider's record: `fold_sources` and a `source_ids` edge cannot change it.

## Searching

`context_search` searches connected memories with the Memory Spaces, under the same project rules. Each goes by its ref, which its card and hits show: `fold-space:<id>`, or `fold-community://<host>/<id>` (`fold:<slug>` and its source id still work as input). A memory on an "only when you pick it" account is listed as not searched, by its ref: name it in `sources` when the operator or your brief asks. What `sources` names comes first; the rest fill what is left. Fold cannot bound a search by date, so a dated search lists fold spaces as not searched. A space's description is its provider's, else its guide's opening, else a line built here, refreshed whenever its account's spaces are listed. Arc keeps no description of its own: to change one, edit the Fold project's description or the repository's `engram/README.md`.

## What leaves the instance

A memory kept outside the instance receives the words of every search made in the projects it is connected to, and the notes saved to it. Arc adds no other gate: the operator chose the provider. Keep out of it what should not leave, as you would for a public Memory Space.

## Saving

`save_memory` lists every place you may save, each under its memory system with how that system is saved to. A connected memory appears there only when it is connected as Use and update, its account is used automatically and its provider takes saves from Arc. A provider's tool reports its own failure (unreachable, over a limit); nothing is queued, so decide what to do next and tell the operator when it matters.
