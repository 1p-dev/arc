---
date: 2026-11-17
kind: build
tags: [memory-providers, members, sharing, fold, fold-control, list_members, set_member, remove_member, memory-card, not-a-member]
topic: A fold space's members through Fold's own member operations, giving on the operator's card
---

# Members through Fold (2026-11-17)

Plan section 07 "What Player One does", task `memory-providers-members-through-fold`. Commits: c6bc8cd8e4 and review fixes 2ed3fb026d.

- `MembersPart` (list, set, remove). Fold's: `memory-providers/fold-cloud/members.ts` over `fold-cloud/control.ts` (the account's `controlUrl` and token; every member route is served by Fold's CONTROL part: `fold-query` answers them `elsewhere`). Routes: `GET`/`POST /v1/spaces/{space}/members` (POST `{ email, level }`), `PUT`/`DELETE /members/{person}` (`{ level }`, label or stored name), `PUT /sharing/teams/{team}` and `/sharing/organisation` (`{ level }`, `null` to stop; both answer `not-available-yet` (501) until 1p holds those grants). Ids go in as one encoded segment; `.`/`..` refused.
- Refusals in words: `member_not_in_organisation` (invite in 1p's console first), `member_needs_admin` (with the level the account holds), `member_kind_not_available`, `member_list_not_set_up`.
- Tool: `set_member` gives or raises only through the `memory` card's `member` action (who is worked out from the target, never free text; the card says who pays, and says plainly when Fold did not say whether it is the operator's organisation); lowering or removing is direct and reported. A list refused for want of a control address or of Admin is said at once, not after a card. Same level: no change. The whole organisation is never Admin. A space named by account+id is looked up in the account's listing for its name, level and payer.
- Control calls honour `Retry-After` on 429/503 up to 6 tries, 30 s each at most (Fold: "a refused call did nothing", safe to send again).
