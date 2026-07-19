---
name: trello
description: "Manage Trello boards, lists, and cards via the Trello REST API. Activate when the user says: add a Trello card, move a card, create a Trello list, update a board, check my Trello."
tier: deferred
tags: [trello, kanban, board, cards, tasks, project]
homepage: https://developer.atlassian.com/cloud/trello/rest/
metadata:
  {
    "openclaw":
      { "emoji": "📋" },
  }
---

# Trello Skill

Manage Trello boards, lists, and cards directly from Easy.

## Secure setup

Trello needs two different values in each authenticated request: an API key and
a user token. Never export them, read them from a file, put them in a URL or ask
the user to paste them into chat.

Collect each value through a secret `user_prompt`, store the returned references in the current project, then load `vault-use`. Trello requires a named adapter that injects both query fields while the agent sees neither value. The generic single-item HTTP binding is not enough. Ask main for that exact adapter and fail closed until it is available. Leave existing `TRELLO_API_KEY` / `TRELLO_TOKEN` setups intact and load `heal-vault-migration` before converting their consumers.

Get the API key and generate its user token at https://trello.com/app-key.

## Operations

Use the named adapter for these Trello REST operations:

| Operation | Method and path |
|---|---|
| List boards | `GET /1/members/me/boards` |
| List board lists | `GET /1/boards/{boardId}/lists` |
| List list cards | `GET /1/lists/{listId}/cards` |
| Create a card | `POST /1/cards` |
| Move or archive a card | `PUT /1/cards/{cardId}` |
| Add a comment | `POST /1/cards/{cardId}/actions/comments` |

## Notes

- Board, list and card IDs can be found in Trello URLs or list responses.
- Treat both credentials as sensitive and scope the adapter to
  `api.trello.com`, the required methods and `/1/` paths.
- Rate limits: 300 requests per 10 seconds per API key; 100 requests per 10 seconds per token; `/1/members` endpoints are limited to 100 requests per 900 seconds
