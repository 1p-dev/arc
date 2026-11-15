# Memory providers

A memory provider is a service that keeps memory and searches it: the instance's chat index, Fold Community (bundled with the instance, or a server the tenant runs) and Fold (1p's cloud service, whose spaces are fold spaces). Search is common to all of them, through `context_search`; each saves its own way, and `save_memory` only says where and how. The design is [private-repo/1p/plans/memory-space-providers/PLAN.md](https://github.com/example-org/private-repo/blob/main/1p/plans/memory-space-providers/PLAN.md).

## The registry

`runtime/src/memory-providers/` is the only place a provider's name is known. Each provider is one folder and one object (`types.ts`, `MemoryProvider`): what it declares (what it serves, what a hit opens, whether a search can be bounded by date), its accounts' facts (where they run, which of the five billing phrases they carry, whether they take saves), how its spaces open, and its save entry. `registry.ts` lists them and answers `providerFor(source)` for a Fold source by the `backend` its row stores. Search, the read action and the span reader open a space through it and read the declaration, never the name. Adding a provider is one folder and one line in the registry.

## Accounts

Memory accounts are the Accounts page's Memory group. The instance's own (its chat index, and its bundled Fold Community when it has one) have no row. An added account is a row in `1p.db`'s `memory_accounts` table (`player-one-db/memory-accounts-schema.ts`, read and written only by `memory-providers/accounts/store.ts`): the provider, the address, Fold's control address, the vault reference of the key or token, and the account's place for Memory, `automatic` or `when-picked`, with when its last step was answered. Adding one lists its spaces with the key before anything is kept. A paying account (Fold) starts as `when-picked` until the last step's yes.

## Connected memories

A space connected from an account is a Fold source made through the Fold Sources service, linked to its projects as any Fold source is, whose row's config carries `memory: { account, everyProject, access }` (`accounts/connection.ts`). `access` is `use` or `update`, and `update` is refused where the account takes no saves. A memory connected to every project reaches each project's search after its own and inherited sources. An agent's `fold_sources` call cannot change one.

## Search and saves

`context_search` searches connected memories as the `memory` source kind. A Fold source goes by `fold:<slug>`, the tag its hits carry, wherever a search, a card or a line names it, unless another source answers to that tag, when it goes by its source id; `sources` takes either (`search/sources/refs.ts`). A memory on a `when-picked` account is left out of a search that does not name it, and listed as not searched with the reason. The sources a call names take the result budget first: in raw mode their rows lead and no Fold cap cuts them, and in ranked mode their candidates are budgeted first and come first in the rows shown and the notes opened (`selectShown`, `hydrate/plan.ts` `namedThenBest`). A raw answer says which cap left a source out: the result cap, which `limit` raises, or the Fold row cap, which naming the source lifts. The caller's own Memory Spaces and the other sources are still searched, and fill what is left. `save_memory`'s route places connected memories connected as `update`, on an automatic account and kept by a provider with a save entry, as the project's own memory or as one every project reads, under their provider's system. Fold has no save entry yet: it gains one when its adapter writes a note.

## Runtime methods

`memory_accounts.list` (read); `memory_accounts.spaces`, `add`, `set_place`, `remove`, `connect`, `update_connection` and `disconnect` (write). `spaces` is a write because it asks the provider with the account's key.
