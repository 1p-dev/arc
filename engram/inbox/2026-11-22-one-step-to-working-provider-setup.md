# One step to working: an agent's setup sets every switch after the operator adds an account (22 Nov 2026)

Operator rulings, given while GitHub Copilot and Google Gemini were being made into complete providers (lane O of the harness agents round):

- "everything should be made into a complete provider with ui and accounts, any capabilities (chat etc?) and ofc model catalogue updated". A harness's own sign-in is a provider account like any other, so the billing consent guard ("Use automatically", "Needs your OK") covers what a harness spends on it; Frank asked "shouldn't there be the usual 'auto or not' (spending) switch that covers that?".
- "these should be managed by agents not really embedded in our image or anything like that - that's the point". Nothing harness-specific is baked into the image: an agent's `harness_setup` installs a harness's CLI on demand into the persistent tools area, and adapters are fetched at first use.
- "the agent should instruct the operator to add an account the usual way (if it can be done via agent that's fine, but usually they add with accounts page right?)". Signing in stays the operator's step on the Accounts page; the agent points there.
- "then it should make sure all switches, routing etc is correct for default, and any toggles are set.. so there's not 100 places for people to go before its working for them". After the operator adds the account, the agent's setup sets everything else with sensible defaults (account places, the harness's account list, routing, the harness agent's account and model, ACP). The operator's journey is: add the account, answer at most one card in the chat if a use can bill, and it works.

The last rule is general: any setup an agent runs for the operator ends with the feature working, not with a list of pages to visit.
