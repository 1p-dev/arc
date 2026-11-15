---
name: memory-providers
parent: memory-router
description: "Memory kept by a provider other than this instance's own Memory Spaces: Fold (1p's cloud memory, fold spaces) and a Fold Community server the operator runs, added as memory accounts on the Accounts page and connected to projects as Use or Use and update. Load when the operator asks to add Fold or a Fold server, connect a fold space or a Fold project to a project, why a connected memory was not searched, what leaves the instance, or what a memory account costs."
tags: [memory, memory-providers, memory-account, fold, fold-cloud, fold-spaces, fold-space, fold-community, connect, accounts, billing, only-when-you-pick-it, pay-per-use, search, save]
metadata:
  player-one:
    emoji: "\U0001F5C4"
disable-model-invocation: true
---

# Memory providers

A memory provider is a service that keeps memory and searches it. Every search is one `context_search` across all of them; each provider saves its own way.

| Provider | What it is | Account | Bills | Saves from agents |
| --- | --- | --- | --- | --- |
| Chat index | This instance's own index of its chats | The instance's own, listed, never added | Included | No: chats are not saved by agents |
| Fold Community, bundled | This instance's Fold, which keeps its Memory Spaces with Engram | The instance's own | Included | Yes: `save_memory`, then the space's inbox |
| Fold Community, a server the operator runs | Its projects, searched and read | Added with the server's address and an API key | Free | No |
| Fold | 1p's cloud memory: fold spaces, kept in order by Fold's sleep | Added with Fold's query address and a personal access token | Pay per use | Not from Player One yet |

## Accounts

Memory accounts are the **Memory** group at the bottom of the Accounts page (`/admin/accounts`). Adding one is the page's Add an account dialog, on its Memory group, or **Add a memory provider** on the Memories page. The key or token goes straight to the vault; Player One lists the account's spaces with it before keeping anything, so a wrong address or key is refused on the spot with Fold's own reason.

Each account has one use, **Memory**, and one switch:

- **Used automatically:** its memories are searched in every search of the projects they are connected to, and offered for saves.
- **Only when you pick it:** a search or a save reaches them only when it names them. A paying account (Fold) starts here, and the last step of adding it asks the operator whether to use it automatically. Switching it on later asks once more. This is the operator's choice about money: do not move it for them, and say what it would cost in searches when they ask.

Removing an account disconnects its memories here. Nothing at the provider is deleted, and the key stays in the vault.

**Test** on an added account's row lists the spaces or projects its key can reach, the check adding it made, and says how many or the provider's refusal ("Fold refused the token ..."). It is the first thing to ask the operator for when a connected memory stops answering.

## Connecting a memory

From an account's row (or the Memories page), the operator connects one of its spaces to some projects or to every project, as **Use** (searched and read) or **Use and update** (agents may also save to it; only where the provider takes saves). It then shows on the Memories page under **From your memory accounts**, with a card saying where it is kept and what leaves the instance. A connected memory is a Fold source underneath, so it also appears among the project's Fold sources.

## Searching

`context_search` searches connected memories with the Memory Spaces, under the same project rules. Each goes by the name its card, its hits and the search's lines show, `fold:<slug>` (its source id works too). A memory whose account is "only when you pick it" is listed as not searched, `only when you pick it`, under that name: when the operator or your brief asks for it, name it in `sources` and it is searched. What you name in `sources` comes first: its hits take the result places before anything else, and the rest (your own memory among them) fill what is left. Fold cannot bound a search by date, so a dated search lists fold spaces as not searched; search again without the dates when they matter. Read a hit as usual with its `fold:<slug>` reference.

## What leaves the instance

A memory kept outside the instance receives the text of every search made in the projects it is connected to, and the notes saved to it. Player One adds no other gate: the operator chose the provider. Keep out of it what should not leave, as you would for a public Memory Space.

## Saving

`save_memory` lists every place you may save, each under its memory system with how that system is saved to. A connected memory appears there only when it is connected as Use and update, its account is used automatically and its provider takes saves from Player One. A provider's tool reports its own failure (unreachable, over a limit); nothing is queued, so decide what to do next and tell the operator when it matters.
