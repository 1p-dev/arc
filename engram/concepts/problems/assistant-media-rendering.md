---
created: 2026-03-25
updated: 2026-10-19
---

# Assistant Media Rendering

Assistant-generated images need a different persistence and rendering path from user-uploaded images.

## Problem

`@assistant-ui/react` rejects assistant `image` parts unless the payload is a `data:` URL. Persisted workspace images also trigger sanitisation if they are represented as assistant image URLs.

If the plugin drops tool-result media details before the UI renders them, the image exists on disk but never appears inline in chat.

## Working Pattern

- Cache `toolResult` media URLs by `sessionKey`.
- Move generated files into `media/generated/` under the target workspace before the assistant message is persisted.
- Append a `<chat-attachments>` manifest to the assistant text message so the attachment pipeline can rebuild signed workspace URLs on reload.
- Convert assistant workspace images into `file` parts unless the source is already a `data:` URL.
- Promote `image/*` file parts back into thumbnails in the thread renderer.

## Related Fixes

- The right-panel workspace navigation must wait for the workspace panel to mount before opening a file preview, otherwise the first click only opens the panel.
- Cross-device moves need an `EXDEV` fallback that copies and unlinks the file.
- Pictures that web tools find (search thumbnails and icons, page previews) are not assistant-generated media: the runtime fetches them once and serves them from its own public route, so a card never carries an address a browser refuses. See [web pictures store](../projects/web-pictures-store.md).

## Multi-manifest bug (2026-03-27)

When both native image output and tool-generated images appear in the same assistant message, the plugin was producing two separate `<chat-attachments>` blocks. The UI parser (`extractAttachmentManifest`) only read the first one, leaving the second as raw text in the bubble. Fix: unified both paths into a single manifest in plugin/index.ts, and made the parser loop over all blocks. Display-side safety nets added to `sanitizeAssistantText` and `stripPromptLeak`.

## Stale toolMediaCache TTL timer race (2026-07-10)

Consecutive image turns ~60 s apart dropped delivery: an image appeared as a broken
attachment, or nothing. Root cause in `runtime/src/sessions/assistant-images-hooks.ts`
(`installAssistantImagesHook`): each `toolResult` with `details.media.mediaUrls`
pushed staged paths into `globalThis.__toolMediaCache` keyed by sessionKey and armed
`setTimeout(() => toolMediaCache.delete(sessionKey), 60_000)`. **Old timers were
never cancelled, and each timer deleted the WHOLE session entry**, so a timer armed by
image N could fire after image N+1's media was cached but before N+1's assistant
message was written, wiping the pending delivery. `__assistantImageCache` (30 s TTL)
had the same latent bug.

Why the UI showed a *broken* image rather than nothing: the model parrots a
`<chat-attachments>` manifest in its own text every image turn (it sees prior
manifests) with an invented uuid + size. The hook normally strips the parroted
manifest and stamps the verified one, but the strip only ran on the media path
(guarded by early returns that are deliberate under dual-eval). When the cache was
wiped the hook early-returned, so the model's fabricated manifest survived and the UI
rendered a broken attachment for a file that never existed. This path **logs nothing**
(early return); the only journal evidence was the parroted manifests.

Fix (2026-07-10, tests in `tests/unit/assistant-images-hook.test.ts`):

1. Both caches now store `{ items, timer }` per sessionKey; re-stashing cancels the
   previous timer before re-arming, and draining cancels it too. A stale timer can no
   longer delete a newer entry.
2. TTL raised to a shared 5 min (`PENDING_MEDIA_TTL_MS`) — the cache must outlive a
   busy turn, and entries drop on delivery anyway.
3. An expiry that still holds undelivered items now logs `[image] pending media
   expired undelivered ...` instead of vanishing silently.
4. **Manifest hygiene by disk existence**: the hook strips any `<chat-attachments>`
   block whose entries do not exist on disk, on *every* assistant message (not just
   the media path). Disk existence (not a marker attribute) is the test because the
   model parrots markers too but cannot fake a file into existence; the hook's own
   manifests always pass (files verified just before stamping), which also keeps the
   dual-eval second pass safe. Entries for other workspaceIds are conservatively kept.

Debug fact worth keeping: the gateway journal logs the model's **raw streamed text
before** `before_message_write` hooks rewrite it, while the session JSONL persists the
**post-hook** message. Diffing the two for one turn shows exactly what a hook changed
(or failed to change). Full detail: an internal note
(`image delivery toolmedia cache ttl race`). Not done: a UI-side "file unavailable"
state for missing attachments.

## Long replies and stable attachment identity

`sliceTailWindow` snaps the raw transcript window back to the head of an
assistant run, including tool rows. A moving 50-row edge inside a long reply
changed its first sequence and remounted settled pictures. The window is
deliberately uncapped within that reply. `makeMediaKeyer` uses workspace
reference, source digest or filename instead of group position.

`rebuildManifestRowContent` preserves tool-call and thinking blocks while
replacing manifest markup and inline media. Sanitised vision image blocks
persist in transcripts; the UI shows the saved manifest file. It is the raw
capture payload as text that stays out. An empty first live-to-durable card
hand-off and signed-URL refresh remain separate accepted limitations.

## History

- 2026-03-25: Initial pattern documented
- 2026-03-27: Multi-manifest bug fixed; display-side safety nets added
- 2026-07-10: Stale toolMediaCache/assistantImageCache TTL timer race fixed; manifest
  hygiene now strips blocks whose files do not exist on disk.

September reconciliation: an internal note.
