# Browser tab title: the conversation first on a chat, the installation first everywhere else

Dated 2026-10-28. Shipped in b39bbb096d; not yet verified on dev-host.

## Operator ruling

Asked as a feature: the page title becomes "Conversation Name | Instance Name" on chats and "Instance Name | Page Name" on regular pages such as the dashboard and flows. Read as: the more distinctive half leads, because a tab is truncated from the right. A chat's name tells one chat tab from another; "Dashboard" is the same word on every installation the operator has open, so there the installation leads. The instance name is Branding's `siteName`.

## Before

`SiteSettingsContext` set `document.title` to `siteName` alone on every page. Because it is an ancestor of every route, its effect ran after any page's own and overwrote it whenever the settings changed, which is how the Sidekick viewer window's file-name title could be replaced by the site name.

## Now

- `ui/src/lib/document-title.ts` (`documentTitle`) is the pure rule. New-chat routes read `New Chat | <instance>` (`NEW_CHAT_TITLE`, the sidebar's own fallback). An open chat reads `<chat title> | <instance>`, and the installation alone until the chat's row arrives, so a named chat never flashes "New Chat". Any other page reads `<instance> | <label>`, where the label is the deepest matching menu row in `MAIN_NAV` plus `ADMIN_NAV` (`activeNavNode` in `nav-tree.ts`, which `activeNavRoute` now delegates to), so a flow detail page is "Flows" and `/admin/models/routing` is "Agent Models". `/search`, `/trash` and `/activity` have no menu row and carry their labels in a small table there. Anything else is the installation alone. The Sidekick viewer (`isSidekickViewPath`) returns null and keeps its own title.
- `ui/src/components/shell/DocumentTitle.tsx` is the only writer of `document.title`. It is mounted just inside `BrowserRouter` in `App.tsx`, above the sign-in and setup gates, and reads the open chat from the URL (`sessionKeyFromChatPath`) and its row from `useSessionIndexEntry`, the read cache the chat's Info button already fills, so it costs no extra request. The session context's `chatTitle` was not used because the session provider sits below the gates and `ChatHeaderControls`, its only setter, is not mounted in every presentation.
- `og:title`, `twitter:title` and the description metas still name the installation from `SiteSettingsContext`.
- Test: `ui/src/lib/document-title.test.ts`.

## Not covered

- Entity pages use their menu row's label, not the entity's name (an agent page is "Agents", not the agent). A page that wants its own name would need a way to hand one to `DocumentTitle`.
- The title before the first render is still the shipped `index.html` default, which is issue #53's scope.
- `chatTitle` and `setChatTitle` in `SessionContext` have no reader; `ChatHeaderControls` still writes them.
