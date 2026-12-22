---
date: 2026-11-13
kind: decision
tags: [models, catalogue, moonshot, kimi, media-understanding, video]
---

# Kimi video through Moonshot: the upload-first adapter is parked until there is a Moonshot key

Kimi's docs say "kimi-k3.1-pro and kimi-k3 support text, image, and video input", but they show video only as an upload:
`files.create(purpose="video")`, then a `video_url` of `ms://<file-id>` (platform.kimi.ai, K3 quickstart and the vision guide, read 2026-11-13).
Inline base64 is shown for images only. `extensions/moonshot/media-understanding-provider.ts` sends video inline as a
`data:<mime>;base64,...` `video_url`, which nothing documents or has proved.

So catalogue revision 216 marks no Moonshot row `video-description`. Moonshot is not in auto video, and Google keeps it
wherever both are keyed. Only an operator who picks a Moonshot model for video reaches the inline path, which now falls
back to kimi-k3.1-pro, the cheapest vision row.

Decided (ARC, with the operator's tag ruling, 2026-11-13): keep the upload-first adapter out of 4.0.25.

When a Moonshot key exists, in one change:
- build the adapter: multipart POST /v1/files with purpose video, then the ms:// reference, then DELETE /v1/files/<id>,
  even on failure;
- prove upload against inline with a live call;
- then mark kimi-k3.1-pro `video-description`.

Related, from the same revision (216, 6ed8c0e32a):
- the K2 series is closed to accounts opened after 2026-10-31 and retires by the end of December;
- kimi-k2.7-code and its HighSpeed are superseded to K3.1 Pro and K3.1 Pro HighSpeed;
- image description moved to K3.1 Pro;
- K3 stays the Kimi API's recommended model (operator ruling).
