# Site Assist

This page explains how [Help](https://docs.host.example.com/parts/help/) works.

Help is a side panel that runs a chat with the installation's main agent beside whatever page the operator is viewing. It is not a separate support agent: the panel opens the same agent, with the same memory, tools and skills, in a session of its own. The customer-facing name became Help on 2026-09-02; every identifier, path, marker and skill name stayed `site-assist`, and this page quotes them as they are.

One question runs through the design: where is the operator, and how much does the assistant genuinely know about that surface.

## The panel

`ui/src/site-assist/` holds the client side: `SiteAssistContext.tsx` owns the registration stack, the open state and the resolver; `SiteAssistPanel.tsx` renders the chat; `DeferredSiteAssistPanel.tsx` leaves its chunk unloaded until first open.

The panel mints its session key, shaped `agent:<agentId>:aa:<uuid>`, when the chat opens and persists it in `localStorage` under `easy.siteAssist.v1`. Minting at open rather than at first send matters, because a programmatic send bypasses `onChatStarted`. One continual conversation therefore survives navigation and reloads, appears in the ordinary chat list, and opens full size at `/chat/<sessionPath>`.

## Definitions and the resolver

A surface declares a definition inline with `defineAssist` and registers it while mounted (`useAssistDefinition`, or `useAssistDefinitions` for a tabbed page). The strict zod schema in `ui/src/site-assist/schema.ts` parses in dev builds only, so a bad definition throws on first render and costs nothing in production. It carries `id` and `title`, the `coverage`, the `summary` the agent always receives, optional longer `context`, the `skills` to load (the `ui-` prefix is enforced), `panel` settings, opening `prompts`, and `hidden`.

Registration is a stack. `resolveActive` takes the topmost entry by precedence `modal > tab > page`, falling back to `GENERIC_ASSIST_DEFINITION` so the opener works everywhere. At the pin, 42 UI files declare 81 definitions.

## The page-context marker

Location travels inside the message, not in the system prompt. `site-marker.ts` appends a hidden HTML comment to every outgoing panel message:

```
<!-- site-context: {"path":"/admin/models","surface":"settings-models","title":"Model routing","coverage":"partial","markers":["Settings › Models"],"skills":["ui-models"]} -->
```

`markers` are the visible `data-assist-surface` labels, outermost first: the fallback that keeps a page locatable with no definition at all. The first message from a newly entered surface also carries `summary`, `coverageNotes` and `context`; later messages from that surface stay slim.

In the message rather than in `extraSystemPrompt` for three reasons: it lands in the transcript, so delivery is inspectable; the prompt prefix stays byte-stable, which protects the cache; and history shows where the operator was at each turn. `ui/src/lib/message-converter.ts` strips it from display. Navigating alone sends nothing: the agent learns of a move from the next marker.

## Coverage levels

| Level | Meaning |
|---|---|
| `full` | Definition plus skill cover the surface and the assistant can act end to end. |
| `partial` | Parts are covered and `notes` says what is not. The recurring caps are interactive sign-in, browser-local state and operator-only controls. |
| `info` | The surface can be explained but nothing actionable is wired to it. |
| `generic` | The built-in fallback. No page-specific material. |

`runtime/assets/skills/ui-assistant-sitemap/SKILL.md` is the record: one row per main area with its route, purpose, coverage level and `ui-*` skill. It is the coverage index, not the route map; `web-ui-pages` and `admin-ui-pages` are the route authority.

## How a skill is chosen

`runtime/assets/skills/ui-assistant/SKILL.md` is the behaviour skill: read the marker, search skills before every panel turn, load the `ui-*` skill it names, act through tools rather than describe clicks, and move the operator only on an explicit ask.

It is force-loaded only while the panel is active. `runtime/src/agents/prompt/skill-injections.ts` adds it to a webchat prompt when `hasDynamicSurface(sessionKey, "site-assist")` is true (`runtime/src/sessions/surface-presence.ts`, where `site-assist` is an `RPC_ATTACHABLE_SURFACES` member) or the user text carries the marker (`hasSiteContextMarker` in `runtime/src/agents/prompt/helpers.ts`), which covers a first send racing the fire-and-forget presence attach. Presence says whether the panel is open now; the marker says where the operator was for one message.

Page material lives in the `ui-*` family under `runtime/assets/skill-data/`, 29 skills at the pin, loaded by exact name because the marker names them; routers (`ui-admin`, `ui-manage`, `ui-layout`) dispatch to leaves. `ui-models` is the worked example: one skill for the four Agent Models tabs, saying what each shows, which tools act on it, and that the page holds off external updates while an operator edit is dirty. The chrome around a page has no route and no marker, so `ui-layout` covers it instead.

## Openers and prompts

`AssistPrompt.tsx` holds the in-page affordances, all routed through `openWithPrompt` so the message carries the surface context.

- **Explain more** is `AssistExplainButton`, a pill beside the page title on 28 pages at the pin. The page supplies the question and one `EXPLAIN_FOLLOW_UP` sentence is appended, so the answer ends by offering to act.
- `AssistPromptButton` fires a definition's predefined prompt by id, or free text the page computes; `mode: "draft"` prefills the composer instead.
- `panel.autoOpen` opens a greeter, an info card and an input that mint nothing until the operator engages. Admin auto-opens on the route transition into the area and reopens from an edge tab.

A repeat send with identical text, surface and path is a no-op open, not a second turn, unless the caller passes `forceSend`.

## Notifications that open the panel

`OperatorRequestAction` in `runtime/src/channels/operator/registry.ts` carries three kinds of one-click action. `site_assist` holds a `prompt` and an optional `label`: clicking it opens Help and sends the prompt into the continual session. `notifySiteAssist` mints one.

The shipped example is the passthrough alert in `runtime/src/gateway/passthrough-hooks.ts`: when a blank-model passthrough request has exhausted every fallback candidate, the hook raises a critical notification labelled "Fix with Player One" whose prompt tells the assistant to repair passthrough routing so Fold indexing resumes. The click in `ui/src/components/OperatorInbox.tsx` takes a server-side claim lease first, so two open windows cannot both send the repair.

## Presentation, stacking and the phone

`panel.presentation` is a hint and the resolver decides: `push` gives a full-height column and shifts the whole shell left, `squeeze` narrows only the content area, `overlay` floats without reflow, and `auto`, the default, resolves to `squeeze`. A registered modal forces `push`. The panel is drag-resizable and its width persists.

Stacking order: full-screen modals sit above the panel, which shares `z-40` with its opener, above page content and the header but below dialogs.

The floating opener is desktop only. On a phone `SiteAssistMobileTabs.tsx` puts a strip at the top of the content area with two tabs, the page and Chat, and the panel takes that area rather than a column. The strip appears only where there is something to switch to: not on a route that already hosts inline chat (`/`, `/chat/`), not where a definition sets `hidden`, and not on generic coverage. Offsets are gated on mobile too, since a hidden panel that still reserves its column leaves a blank gutter.

## Giving a new page coverage

The procedure lives in the `building-page-assistant` dev-skill. In outline:

1. Inventory the area's surfaces from the route table and `web-ui-pages`, excluding routes that already host a chat and anything behind Development mode.
2. Work out how each surface behaves: its reads and writes, what makes it update live, its draft guards and browser-local state, and which agent tool matches each page capability. A capability with no tool behind it is a coverage cap to report.
3. Choose the pieces: a definition always, a `data-assist-surface` marker where the surface owns tabs or modals, a `ui-*` skill only where there is real depth, a router for an area of siblings.
4. Set `coverage.level` honestly and say in `notes` where the help ends.
5. Register the definition, update the sitemap row, and rebuild the bundled skills index so a new child skill is discoverable.
6. Verify live: open the panel, send a message, and confirm the marker carries the right path, surface, skills and coverage.

The assistant acts through the same tools the pages call, so a page gains coverage when a definition says what it is and a skill says how to work it.

## Related

- [Skills mechanism](../runtime/skills.md)
- [Prompt assembly and instruction scopes](../runtime/prompt-assembly.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Models, providers and routing](models.md)
- [Web UI architecture](../ui/README.md)
- [Help](https://docs.host.example.com/parts/help/)
