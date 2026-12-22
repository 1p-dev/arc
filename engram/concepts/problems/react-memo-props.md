---
created: 2026-05-21
updated: 2026-09-30
---
# React Memo Props

Inline array and object props defeat memoisation because they create a new reference on every render.

## Symptom

A memoised child still rerenders, loses scroll position, or resets transient UI when the parent updates unrelated state.

## Rule

Hoist stable arrays and objects, use `useMemo` for derived values, or pass primitive props when possible. Treat prop identity as part of component state design, especially for panes that preserve scroll or selection.

## Duplicate keys can leave dead DOM

Sibling keys must be unique across different component types too. Sidekick `ConnectionView` and `PanelFrame` both keyed on `active.config.id` left the view's DOM visible after its React fiber unmounted: Back fired but the view and its checkboxes became inert while another subtree kept updating. Production strips the duplicate-key warning and no exception reaches an error boundary. A jsdom journey with and without the sibling exposed the fault; the panel's `App.test.tsx` now rejects React same-key warnings. Render the actual transition, not just constants or handlers. The September 20 handover's no-DOM-test item was resolved by this regression test.

Mocked context identity also matters: a `useGateway` mock returning a fresh object on every render loops effects keyed on gateway, including operator-card/settings reads. Use one hoisted object like the real provider. Transcript row identity needs the real converter and assistant-ui list in the test, because stable message IDs alone cannot stop an index-keyed list from remounting when leading rows are inserted; see [[chat-rendering-and-audio]].

## Related

- [[routed-ui-state]]
- an internal note
