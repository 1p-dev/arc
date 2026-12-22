> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Sign-in screen shows the tenant display logo again (2026-09-22)

Operator request: when an instance has a brand logo set, the sign-in screen shows it in the top slot, and the Player One wordmark moves, smaller, below the panel description.

- `ui/src/components/setup/LoginLogo.tsx`: `useTenantLogo()` fetches the pre-auth `/__branding__/settings.json` echo once per page load (module-level promise cache, shared by the desktop panel and the mobile header). Only `hasSiteLogo === true` yields a logo, rendered from `/__branding__/logo.png?v=<updatedAt>`. `logo.png` serves generated initials when no logo exists, so the flag is the only valid existence signal. A failed fetch, a non-OK response or an image `onError` falls back to the white Player One wordmark in the top slot.
- `ui/src/components/setup/SetupForm.tsx`: desktop shows the tenant logo at `h-[35px]`, with `PlayerOneLoginMark` at `h-4` under the panel description. Mobile has no panel description, so Player One (`h-4`) sits under the tenant logo (`h-7`) in the mobile header. Each mobile mark is wrapped in its own row, because the marks carry `self-start`, which a column container would left-align.
- Operator decision: the logo goes on the slate panel as is, with no backing plate. I offered a white plate, a separate dark-surface logo slot and a light panel; the operator chose none of them. This knowingly reverses the 2026-08-14 ruling (`d71734e21`), which removed tenant branding because dev-host's slate wordmark was invisible on the slate panel. A dark tenant logo reading poorly there is accepted.
- The topbar wordmark is deliberately not consulted: it is drawn for the operator's topbar colour.
- Tests: `ui/src/test/login-logo.test.tsx` (logo set, no logo, echo unreachable, image error, one shared fetch).

## Current retrieval

- an internal note
- an internal note
