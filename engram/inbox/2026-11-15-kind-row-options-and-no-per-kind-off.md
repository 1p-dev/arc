---
date: 2026-11-15
kind: decision
tags: [routing, ui, kind-pages, routing-list, row-options, accounts, used-for, not-routable, per-kind-off]
topic: A kind page's row options, and why there is no Turn off for one kind yet
---

# A kind page's row options, and why there is no Turn off for one kind yet

Frank, 2026-11-15, on Image Models and every other model page but chat: "we need to have a 'turn off' or something - so you can stop it being in the 'only when you pick it' list, which right now requires going to 'accounts' page - lets remove 'use automatically' and put it and remove in an options dropdown like have on accounts".

- **Built:** every row on the kind pages (Decision Models, Web search, Image Models with Vision's images, video and PDFs, Voice Models' Speech, Transcription and Live calls, Embedding Models) has the Accounts rows' own options trigger in place of its button across the line: the sliders button opening a panel of tiles. Below the line it holds Use automatically, above it Stop using automatically, then Open account, which opens `/admin/accounts?account=<profile id>` on the provider's first connection (from onboard.status through `loadProviderAccounts`, `profileIdsByProvider`). The move is the list's own (`RoutingList`'s `renderOptions` hands the page `across`), so the billing question and the one `routing.model.setSwitch` write are unchanged. Agent Models keeps its buttons. Code: `ui/src/components/settings/model-lists/KindRowOptions.tsx`, `ui/src/components/row-options/RowOptions.tsx` (the tile moved there from ProvidersSection, which imports it).
- **Not built, and why:** a Turn off for one kind. The brief assumed the Accounts Used for switch takes a model off a kind's page. It does not: `providers.setAccountPlace` with `not_routable` is "Only when you pick it", and the kind resolver puts every row of a kept-out account in the lower list with `decidedBy: "account"` ("Its account is off for this use"). The canon has two account places (`routable`, `not_routable`) and two model switches (`always`, `never`), and "off" (serves nothing, picked or not) exists only for a whole provider, a parked account or an ignored model. A row leaves a kind's page only when its provider has no account at all (`not-connected`). So "remove from Only when you pick it" needs a new level in the rule: a per-kind off for a model (a third model switch) or for an account (a third account place), with a way back on the page or on Accounts. That is a canon change and needs Frank's ruling.
