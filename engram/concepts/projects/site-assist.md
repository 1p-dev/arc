---
created: 2026-06-12
updated: 2026-10-19
---
# Site Assist

Site Assist is the Help side-panel chat for helping users from inside the web UI without leaving the current page.

## Shape

- UI surfaces register inline assist definitions while mounted. The resolver chooses modal over tab over page, then falls back to a generic definition.
- Page context travels as an in-message `site-context` marker, not as `extraSystemPrompt`. This keeps prompt prefixes stable, leaves an inspectable transcript trail, and works for both composer sends and programmatic prompt sends.
- The panel mints and persists its own main-agent session key as soon as it opens; it must not rely on `onChatStarted`, which programmatic sends bypass. Opening it writes no session row: `session_index.assignInitial` runs at the first message (`SiteAssistPanel` `assignToDefault`), so "Chat about this file" starts a conversation keyed but unstored until then, and the site-context marker carries `file` and `savedSinceLastMessage` (an internal note).
- "The side chat lost its controls" on a page the Sidekick extension was driving is usually Chrome's "started debugging this browser" infobar (56 px) shrinking the viewport, not a code change: see an internal note.
- `data-assist-surface` is the universal location fallback. Definitions enrich behaviour, but visible markers and URL keep every page locatable.
- Behaviour belongs in the `ui-assistant` skill. Generic webchat skills should not absorb Site Assist-specific rules.
- Surface presence says whether the panel is open; per-message markers say where the operator is.
- Opening prompts are idempotent by text, surface, and path to avoid repeat-click spam.
- Empty-chat greetings are display-only UI state. Do not `chat.inject` a greeting before a server session exists, and do not use `initialMessages` that will be wiped by the first empty history fetch.
- Auto-open should resume an existing assist chat as a full chat. Use the greeter only for first visits with no assist session yet.
- The panel can hide its own surface attach/detach notices via `hiddenSystemNotices`, while the full chat still shows them and the agent still receives them.
- Site Assist began desktop-only; phones now get a tab strip (SiteAssistMobileTabs). Button, panel, auto-open, and shell offsets
  must all be mobile-aware; hiding the panel is not enough if the squeeze/push
  offset still reserves space.

## Skill Loading Scope

`ui-assistant` is Site Assist side-panel behaviour, so it is loaded only while
the panel is active. It is not part of every agent prompt sent through the Player One
web UI.

- `runtime/src/agents/prompt/builder-hook.ts` still force-loads `channel-webchat` for
  any webchat-sourced prompt, but adds `ui-assistant` only when
  `hasDynamicSurface(sessionKey, "site-assist")` from
  `runtime/src/sessions/surface-presence.ts` is true, or the current user text carries a
  `site-context` marker.
- The marker is the fallback trigger, not the primary one. It keeps an immediate
  or programmatic first panel send correct while the UI's fire-and-forget
  presence attach is still in flight. Detection is `hasSiteContextMarker` in the
  dependency-free `runtime/src/agents/prompt/helpers.ts`.
- Presence itself comes from `SiteAssistPanel` passing
  `presenceSurface="site-assist"` to the runtime provider
  (`ui/src/site-assist/SiteAssistPanel.tsx`), which registers via
  `useSurfacePresence`. `site-assist` is in `RPC_ATTACHABLE_SURFACES`.
- A session key shape cannot stand in for panel detection. `:aa:` is the
  ordinary Assistant UI webchat key, not a Site Assist-specific channel.
- Scoping adds no new class of cache transition, because the prompt already
  rewrites its standing surface context on a real panel attach or detach.
- Expected behaviour: an ordinary full-chat turn on any agent carries
  `channel-webchat` and no `ui-assistant`; a turn sent from the open panel
  carries `ui-assistant`, including the first immediate or programmatic send;
  closing the panel drops it from later ordinary webchat turns. Voice,
  messaging, subagent and job prompts are unchanged. Guarded by
  `tests/unit/prompt-builder-stability.test.ts`.
- The shipped `ui-assistant` skill description states the scoped rule, so the
  metadata and the loader agree.
- Superseded 2026-07-17 by the above: commit `56e7017c0` treated
  `promptSource === "webchat"` as sufficient and force-loaded `ui-assistant` for
  every webchat-sourced agent regardless of role or panel presence. That was a
  deliberate v1 cache-stability shortcut taken before surface detection existed,
  and its own source comment said to revisit it. Do not reinstate it.
- Leftover: `bootstrapped` in `ui/src/site-assist/SiteAssistContext.tsx` still
  describes the superseded first-load-plus-hint design. It is dead state, safe
  to remove separately, and does not affect prompt loading.

## UI Rules

- The user-facing name is Help; internal paths and markers stay `site-assist`.
- `search-border-glow` sets `position: relative`. Fixed hosts using it need `!fixed`, and content needs a z-index above the glow pseudo-element.
- Agent navigation rides `panel_command` with root-relative paths, validated in plugin and UI. Consent is a policy rule: without an operator ask or accepted offer, emit a normal link.
- Final stacking policy: full-screen modals sit above the Help panel. The panel and FAB sit above the page but below dialogs/popovers; the reconnecting overlay sits above everything.
- Assistant links should render readable markdown labels with root-relative paths. The path is the target, not visible prose.

## Coverage Authoring

- Add coverage page-by-page through inline `defineAssist` definitions plus
  `ui-*` child skills under `ui-assistant`; use
  `dev-skills/player-one-builder-skills/building-page-assistant` as the builder
  procedure.
- Coverage levels must be honest: `full` only when the agent can act end to
  end, `partial` when auth/browser-local/operator-only boundaries remain, and
  `info` for read-only or monitoring surfaces.
- Runtime skill prose should name tools and skills, not teach `tools_load`
  syntax. Label each backticked name as a tool, toolset, or skill. Avoid source
  paths, gateway RPC/event names, React symbols, and markdown file links.
- Use "Related places" route links only where they help navigation, and close
  the section with the `page.navigate` panel command and `web-ui-pages` as the
  route authority.
- Verify live coverage by checking the floating button and hidden `site-context`
  marker. Typecheck/build only prove that definitions compile.

## Support Reporting

User-facing problem reporting is a runtime skill flow, not a browser component
that can read client state directly. The agent has no DOM, full URL, screen, or
logged-in customer identity. Page location comes from the `site-context` marker;
chat/session identity comes from a chat-info style tool; safe instance facts
come from an allowlisted environment-info tool. The skill should ask the user
for name/email and visible symptoms, then submit a report without diagnosing or
promising a fix.

The environment-info route was narrowed by the 2026-07-16 privacy tightening:
the shipped `bug-report` skill now says not to call `env_info` for a report at
all, and not to collect instance, tenant, account, job, workspace, order, device
or pairing identifiers. The only permitted identifier is a session URL,
`sessionKey`, or `sessionId` the user has explicitly approved for that specific
destination, and name/email survive only as private requester fields.

Support intake requests must keep support-system credentials server-side. The
tenant or agent submits a JSON report with optional screenshot data URLs; the
central intake handler uploads attachments and creates the support ticket.
Without a user email, do not submit on their behalf; offer the public support
email/path instead.

### Support-Access Consent

The `bug-report` skill must always ask whether the user permits authorised Player One
administrators and support agents, including Player One's AI support agents, to sign
in to their instance and review the relevant chat thread. The wording shipped in
`plugin/skills/bug-report/SKILL.md` is:

> Do you give authorised Player One administrators and support agents, including
> Player One's AI support agents, permission to sign in to your Player One instance and
> review this chat thread if needed to understand the problem or verify a
> repair? This is optional; I can still submit the report if you say no.

- Ask it separately from consent to include a session URL, `sessionKey`, or
  `sessionId`. Approving a session handle is not approving instance or thread
  access, and neither is simply having shared one in chat.
- Record `Approved` only after a clear yes. A refusal, silence, or an ambiguous
  answer is `Not approved`. Approval is optional and must never block the
  report.
- The decision belongs in the private support ticket only, as the
  `Support access:` line of the report template. Keep it out of every public
  issue; the pre-submit check verifies the line matches the user's answer for a
  private ticket and requires removing it from a public draft.
- The permission is scoped to investigating that one report and verifying a
  repair. It does not authorise unrelated access or changes.
- The required closing disclosure must restate the decision plainly, alongside
  what was and was not sent.
- Skill edits need the build-time skills index regenerated with
  `npm --prefix plugin run build:index`, the frontmatter description kept under
  1,024 characters, and LF line endings.

## Related

- [[surface-presence]]
- an internal note
- [[skill-and-tool-surface-management]]
- [[panel-command]]

## History

- 2026-06-12: Created for Site Assist v1, the `ui-assistant` skill, page context markers, presentation modes, prompt idempotency, and Player One Support naming.
- 2026-06-16: Updated with empty-state greeting, selective notice filtering,
  final z-index policy, and link-rendering rules.
- 2026-06-19: Added the desktop-only mobile-offset rule.
- 2026-06-20: Added page-coverage authoring rules, coverage honesty, related
  places, and live verification requirements.
- 2026-06-25: Added support-reporting skill/tool architecture and agent
  visibility limits.
- 2026-07-16: Added the mandatory support-access consent question to
  `bug-report`, its `Approved` / `Not approved` recording rules, and its
  private-ticket-only placement, and reconciled the earlier environment-info
  line against the tightened no-`env_info` privacy rule. Full detail in the
  an internal note.
- 2026-07-17: Scoped `ui-assistant` force-loading to an active Site Assist
  surface, with the `site-context` marker as the first-send fallback, retiring
  the global webchat force-load from `56e7017c0`. Full detail in the
  an internal note.
- 2026-09-02: Renamed Help by operator ruling; internal paths and markers stay `site-assist`. The rename covers the panel header, the floating opener, the page tooltips ("Help with jobs"), the notification that opens it, and the `ui-assistant` skill's name mapping.

## Mobile mount gate

Mobile layout is irrelevant if the app-shell lazy wrapper returns `null` before constructing Site Assist. The wrapper now lives with the Site Assist surface and gates only on open state, preserving lazy loading while allowing the mobile panel to mount. Regression coverage must render the wrapper at a mobile viewport and prove the panel is reachable; source-text assertions and class checks cannot establish mountability, and live acceptance also hit-tests the tab strip and bottom navigation. See an internal note.
