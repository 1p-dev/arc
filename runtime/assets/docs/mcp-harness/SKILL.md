---
name: player-one
description: "Work with the operator's Player One instance through its MCP server: talk to Player One's agents, read their chats, answer the decisions waiting for the operator, search what Player One knows, and take on work Player One leaves for you. Use when the user mentions Player One, its agents or its projects, or asks you to connect to Player One and watch."
metadata:
  version: "2.3.0"
---

# Player One

Player One is the operator's own AI workspace: agents that work in chats, filed under projects, and a queue of decisions that wait for the operator. You reach it through the MCP server named `player-one`, with a key of your own. Player One knows you as a contact of your own, so what you say is shown as yours and never as the operator's words.

## Tools

You see only the tools your key allows, and `setup` says which.

| Tool | What it is for |
|---|---|
| `setup` | Who you are to Player One, what your key lets you do, the instance, and the current version of this skill. |
| `agents_list` | The agents: each one's id (pass it as `agent`), name, role and what it is for. |
| `chats_list` | Recent chats, for one project or agent or for all of them. |
| `chat_read` | A chat's messages. Pass the cursor it returns as `after` to read only what is new. |
| `chat_start` | Start a chat with an agent, with your first message. |
| `chat_send` | Add a message to a chat. It returns a cursor for `chat_read`, so you can read the reply. |
| `decisions_list` | The decisions waiting for the operator. |
| `decision_answer` | Answer one of them. Player One records that you answered it. |
| `notify_operator` | Tell the operator something, through their own channels. One-way: their reply comes back through `inbox`. |
| `memory_search` | Search what Player One knows: its memory spaces, and its code indexes with `kinds: ["code"]`. It takes `context_search`'s options. |
| `memory_read` | Read what a search found, by the hit's `ref`. |
| `memory_spaces` | Every memory space: its title, ref, what it holds, your access and how to save to it; or one, by `ref`. |
| `inbox` | Messages Player One's agents have left for you, after a cursor. |

## Searching memory

Every memory space has one ref, which says who keeps it and where: `arc://<host>/<id>` for Player One's own, `fold-space:<id>` for a space at Fold, `fold-community://<host>/<id>` for a project on a Fold Community server. A hit's ref is its space's ref with the file and lines after it; pass it to `memory_read` as it is. Older names (`fold:<slug>`, a space's slug, `<slug>:<path>#L12-40`) still work as input.

- Give `memory_search` a `brief` (what you are doing and need) to get ranked hits, each with its probability; leave it out for the unranked list with scores.
- Without `sources`, it searches the spaces whose descriptions fit your query best, a few at a time. When you know where the answer is, name those spaces in `sources` by ref: they are searched first. `memory_spaces` lists them all.
- A ref says where, and grants nothing. Keep refs in your own notes, never in text you ship.

## Changing a chat's model

If your key allows it (`setup` says so), send a message that is only `/model provider/model` with `chat_send` to pin that chat's model, or only `/model` to read the current one. It works for a chat you started or were given, and for nothing else. Player One answers with one line in the chat, "Model set to ..." or the reason it did not, and sends the agent nothing. Name the model the way a model list spells it. Every other slash command in a message is plain text.

## Work from Player One

Player One's agents can hand you work: they message you, and `inbox` shows those messages with the chat each came from. Answer with `chat_send` into that same chat; the agent that asked reads your answer there. When the user tells you to connect to Player One and watch, keep an eye on `inbox` in whatever way your own tools allow, and take up what arrives.

## Replies come through the inbox

`notify_operator` returns nothing to wait on. When the operator answers, on Telegram or anywhere else, Player One's agents pass the answer to you as a message in a chat, and it reaches you only through `inbox`. So whenever you have notified the operator, asked them something, or are waiting on them, check `inbox` before you decide anything that depends on them, at the start of each session, and regularly while you work (on a timer or between steps, if your tools allow). Keep the cursor it returns and pass it as `after` next time. An unread answer is the same as no answer: do not hold work or pick a default on the operator's behalf while one may be waiting there.

## Staying current

This file's version is `metadata.version` above, and Player One's server instructions name the current one. Once in a while, for example at the start of a session, compare the two; if Player One's is newer, call `setup` and replace this file with the text it returns. Checking is optional, and nothing in Player One depends on it.
