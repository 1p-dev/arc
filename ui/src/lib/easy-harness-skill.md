---
name: easy
description: "Work with the operator's Easy instance through its MCP server: talk to Easy's agents, read their chats, answer the decisions waiting for the operator, search what Easy knows, and take on work Easy leaves for you. Use when the user mentions Easy, its agents or its projects, or asks you to connect to Easy and watch."
metadata:
  version: "1.0.0"
---

# Easy

Easy is the operator's own AI workspace: agents that work in chats, filed under projects, and a queue of decisions that wait for the operator. You reach it through the MCP server named `easy`, with a key of your own. Easy knows you as a contact of your own, so what you say is shown as yours and never as the operator's words.

## Tools

You see only the tools your key allows, and `setup` says which.

| Tool | What it is for |
|---|---|
| `setup` | Who you are to Easy, what your key lets you do, the instance, and the current version of this skill. |
| `agents_list` | The agents: each one's id (pass it as `agent`), name, role and what it is for. |
| `chats_list` | Recent chats, for one project or agent or for all of them. |
| `chat_read` | A chat's messages. Pass the cursor it returns as `after` to read only what is new. |
| `chat_start` | Start a chat with an agent, with your first message. |
| `chat_send` | Add a message to a chat. It returns a cursor for `chat_read`, so you can read the reply. |
| `decisions_list` | The decisions waiting for the operator. |
| `decision_answer` | Answer one of them. Easy records that you answered it. |
| `notify_operator` | Tell the operator something, through their own channels. |
| `memory_search` | Search what Easy knows, across its memory spaces. |
| `memory_read` | Read what a search found, by its `ref` (`<space>:<path>#L<start>-<end>`). |
| `inbox` | Messages Easy's agents have left for you, after a cursor. |

## Work from Easy

Easy's agents can hand you work: they message you, and `inbox` shows those messages with the chat each came from. Answer with `chat_send` into that same chat; the agent that asked reads your answer there. When the user tells you to connect to Easy and watch, keep an eye on `inbox` in whatever way your own tools allow, and take up what arrives.

## Staying current

This file's version is `metadata.version` above, and Easy's server instructions name the current one. Once in a while, for example at the start of a session, compare the two; if Easy's is newer, call `setup` and replace this file with the text it returns. Checking is optional, and nothing in Easy depends on it.
