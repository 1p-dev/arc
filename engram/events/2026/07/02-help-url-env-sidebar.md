# HELP_URL env var → sidebar Help item (white-label help centre)

**Ask:** infra will start setting a `HELP_URL` env var on tenant gateway
processes; when present, the sidebar account-menu Help popup must open it
instead of the hardcoded `https://1p.dev/help/`.

**Mechanism — reused the site-settings client echo, no new channel:**

- `plugin/src/site-settings.ts` — new `resolveHelpUrl()` reads
  `process.env.HELP_URL` (trim, ≤2048 chars, `new URL()` parse, http/https
  only) and `toClientSettings()` injects it as `helpUrl` into the
  authenticated `site.settings.get`/`set` RPC echoes. It echoes the
  **canonicalised `url.href`, never the raw string**: WHATWG parsing is
  lenient (`https:host` with missing `//`, backslashes, internal tabs all
  parse as https), and a raw echo of those forms would silently fail the
  UI's strict `^https?://` gate — the deployment's HELP_URL would vanish
  with no trace, falling back to the default. Canonicalising makes both
  validators provably agree. (Found by adversarial review; verifier
  reproduced all lenient-parse forms on Node.)
- **Pre-auth echo opts out.** The unauthenticated `/__branding__/settings.json`
  route (http-routes.ts) now calls
  `toClientSettings(s, index, { includeHelpUrl: false })`: nothing pre-auth
  consumes `helpUrl` (the sidebar gets it via the authed RPC), and the route
  serves with `Access-Control-Allow-Origin: *`, so an operator's help-desk
  URL (possibly a tokenized SSO or internal-KB link) must not be published
  to anonymous/cross-origin readers.
- **Never persisted.** `normaliseSiteSettings` strips unknown keys on save,
  so a client echoing `helpUrl` back through `site.settings.set` can't write
  it to `site-settings.json`; the set-response re-injects it, so it also
  survives the UI's optimistic-update round-trip.
- `ui/src/contexts/SiteSettingsContext.tsx` — `helpUrl?: string` on the
  `SiteSettings` interface; `normaliseSettings` accepts it only when it
  matches `/^https?:\/\//i` after trim (defence in depth — the value is
  handed to `window.open`).
- `ui/src/components/Sidebar.tsx` — const renamed `DEFAULT_HELP_URL`;
  `AccountMenuContent` reads `useSiteSettings().settings.helpUrl ||
  DEFAULT_HELP_URL`. Both call sites (expanded + collapsed sidebar) go
  through this one component. The mobile menu sheet has no Help item today,
  so nothing to change there.

**Known gap (deliberate scope, confirmed by review):** on phones (<md) the
Sidebar never mounts — `Layout.tsx` swaps in `BottomTabBar` +
`MobileMenuSheet`, whose footer has only Settings and Log out. There is
currently **no in-app path to any help centre on mobile** (pre-existing; this
change didn't remove anything). If Help should be reachable everywhere,
`MobileMenuSheet` needs a Help row reading `settings.helpUrl ||
DEFAULT_HELP_URL`, and `DEFAULT_HELP_URL` should be centralised/exported.
- `tests/unit/branding-assets.test.ts` — pins the echo behaviour: valid
  http(s) echoed, whitespace trimmed, unset ⇒ absent, and
  `javascript:`/`data:`/`file:`/malformed/oversized all rejected (env
  saved/restored per test).

**Why http(s)-only matters:** the URL rides the pre-auth settings echo and is
opened client-side with `window.open`; a `javascript:` value must never reach
the wire. Validated server-side at echo time (env is infra-controlled, but
cheap insurance) and again client-side.

**Version skew:** old plugin + new UI → no `helpUrl` in echo → default URL.
New plugin + old UI → extra field ignored. Both safe.

**Verified:** vitest unit suite (18/18 in branding-assets, incl. the
canonicalisation and pre-auth-omission pins), `tsgo -p plugin/tsconfig.json`
clean, `ui tsc -b` clean, eslint clean on touched UI files. Adversarial
review workflow (3 dimension reviewers + per-finding refutation agents) ran
over the diff; both actionable findings fixed, one scoped follow-up recorded
above.
