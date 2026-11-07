---
name: trello
description: "Manage Trello boards, lists, and cards via the Trello REST API. Activate when the user says: add a Trello card, move a card, create a Trello list, update a board, check my Trello."
tier: deferred
tags: [trello, kanban, board, cards, tasks, project]
homepage: https://developer.atlassian.com/cloud/trello/rest/
metadata:
  {
    "player-one":
      { "summary": "Managing Trello boards, lists and cards through the Trello REST API, with the API key and token held in the Vault. For any agent when the user names Trello: adding or moving cards, creating lists, checking a board.", "emoji": "📋" },
  }
---

# Trello Skill

Manage Trello boards, lists, and cards directly from Player One.

## Secure setup

Trello needs two different values in each authenticated request: an API key and
a user token. Never export them, read them from a file, put them in a URL or ask
the user to paste them into chat.

Collect each value through a `secret` field in a `form` card, store the returned references in the current project, then load `vault-use`. Run Trello requests through `player-one-vault` with both command references in the required `key` and `token` query fields. The creating agent can use them immediately; request access if another agent or project needs them. Leave existing `TRELLO_API_KEY` / `TRELLO_TOKEN` setups intact and load `heal-vault-migration` before converting their consumers.

Get the API key and generate its user token at https://trello.com/app-key.

## Operations

Use `player-one-vault curl 'https://api.trello.com/1/...?key=vault:{key-item-id}&token=vault:{token-item-id}'` for these Trello REST operations:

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
- Treat both credentials as sensitive. The Trello API requires them in query fields, so the child process receives them as normal URL data.
- Rate limits: 300 requests per 10 seconds per API key; 100 requests per 10 seconds per token; `/1/members` endpoints are limited to 100 requests per 900 seconds
