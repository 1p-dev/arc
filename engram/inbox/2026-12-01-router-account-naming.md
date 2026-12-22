# Router accounts named by Arc, once, after a confirm (A-1201-12)

1 Dec 2026, PR #773 (stacked on #768). Decision: D-1201-router-accounts-named-at-connect in the arc's plans repository.

Where it lives: the write is `extensions/cliproxy/src/management-write.ts` (hook `assignRouterAccountPrefixes`, route `credentialPrefix` in `management-api.ts`); the run is `src/agents/providers/router-account-naming.ts` (lazy through its `.runtime.ts`); which accounts count as unnamed and which names they get is the pure `router-account-names.ts`; the counter is `meta.routerPanel.nextAccountNumber` (`gateway/router-panel/config.ts`, only goes up, kept by link and clear); the triggers are `providers connect_router` (inside its confirm), `providers name_router_accounts` (own confirm) and `routers.panel.nameAccounts` (operator dialog in `RouterUnnamedAccounts.tsx`).

Why "unnamed" is read from the models answer: CLIProxyAPI v8.0.52's credentials list never sends `prefix`. An account is named only when its models answer lists models, is not cut and has no `/` id; the plugin checks again right before each write, so a customer's own prefix is never overwritten.

Traps: config-sourced accounts (from `config.yaml`) are not in the credentials list and the fields route answers 404 for them; plugin-made accounts answer 409. Both are skipped, not failures. A failed write stops the run and clears what that run named, so there is no half-named router. The write takes effect at once in the router's model registry (seen live on 8.0.52), but Arc's own derived accounts follow only after the discovery refresh the run triggers.
