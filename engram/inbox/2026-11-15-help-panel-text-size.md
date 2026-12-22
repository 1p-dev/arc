# The Help panel and the chat's text size

Frank (2026-11-15): "the admin chat doesnt respect the font size settings from regular chat". The admin chat is the Help panel (`ui/src/site-assist/SiteAssistPanel.tsx`), which opens beside Admin pages.

## What was found

- The panel draws its conversation with the chat's own `Thread` (`squeezed`), so its replies (AssistantMessage, `textPart="reply"`), the operator's words (OperatorText, `"operator"`) and its input (`[data-thread-composer-area] textarea`) carry the marks the `[data-chat-text]` rules in index.css read. Measured in Chromium at Small, Default and Large: they followed already, live too, when the size changed in Chat settings while the panel was open.
- The one thing that did not follow was the panel's opening line in an empty conversation (`AssistChatIntro`), a plain `<p>` at 16px. It is now `ReplyText`, the same 16px at Default.
- Not changed, by design of the text size (8a9ec56782): the greeter shown before any conversation exists (an info card and a small input), cards in a message (a teammate's message, `SubagentInline`), and the Sidekick panel. The right-panel chat in `ChatArtifactWorkspace` is the main chat's own Thread and already follows.
- If Frank still sees the panel at the old size, the next things to check are which build his instance runs (the text size shipped in v4.0.25) and whether he was looking at the greeter rather than a conversation.

## The harness

- The chat settings gallery takes `?help=1` (a conversation of one exchange) or `?help=empty` and mounts the real `SiteAssistPanel` beside the chat (`ui/dev-cards/gallery-chat-settings-help.ts`). The panel's aside carries `data-site-assist-panel`.
- Gotcha: the chat sync always asks `chat.history.page` first, and the shell gateway's catch-all answers `{}` with `ok: true`, which reads as an empty page. A stand-in that answers only the legacy `chat.history` shows an empty conversation (the first run of the spec measured the opening line and passed the reply check by accident). Answer the pager, and make the check tell the reply from the opening line by its words.
- `ui/e2e/chat-text-size.spec.ts`, "the Help panel beside a page": the reply, the operator's text (sent with the panel's site-context marker, which the bubble strips), the input, the opening line, the title keeping 14px, and a size chosen in Chat settings reaching the open panel.
