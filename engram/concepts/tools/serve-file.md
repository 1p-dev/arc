---
created: 2026-03-28
updated: 2026-03-31
---

# serve_file Tool

Ephemeral file serving tool for throwaway content only. Serves files from the gateway filesystem at public URLs. Solves the impedance mismatch between "tool returns binary data" and "user needs to see it in browser".

**Scoped to ephemeral content** (2026-03-31): QR codes, one-time previews, and other throwaway items only. For persistent content delivery, agents should use `workspace_write_file` instead -- the workspace file viewer already has built-in Plyr video player, audio player, PDF viewer, etc.

## How it works

- HTTP route at `/__files__/<token>/<filename>` on the gateway domain (valid TLS cert)
- 32-char hex token in URL is the auth (no gateway token needed)
- `auth: "plugin"` route -- URL-embedded token is the only authentication
- Auto-expiry with periodic cleanup
- Traefik must route `/__files__` to gateway (added to base `ops/deploy/docker-compose.yml` on 2026-03-31; was previously only in override)

## Actions

| Action | Description |
|--------|-------------|
| `serve` | Serve a file from a path on disk |
| `write_and_serve` | Write small base64 content and serve it |
| `list` | List currently served files |
| `remove` | Remove a served file |

## Access

Available to all agents (workers, coordinator, main).

## Key file

`runtime/src/agents/tools/serve-file.ts`, reached from the plugin through the `player-one/plugin-sdk/player-one-hosting` migration seam

## History

- 2026-03-28: Created to solve WhatsApp QR code display problem; generic design for any binary-data-to-URL bridge
- 2026-03-31: Scoped to ephemeral/throwaway content only; description warns against persistent content use; `workspace_write_file` repositioned as primary delivery tool; `/__files__` Traefik route added to base docker-compose.yml
