# Hosting and interactive pages

This page explains how [The preview pane](https://docs.1p.dev/parts/preview-pane/) shows a running site, and what happens underneath [A website built beside you](https://docs.1p.dev/recipes/website/).

Four tools put something in front of the operator, and they are not interchangeable.

| The output | Tool | What it does |
|---|---|---|
| One workspace file, an HTML page with its own CSS, JS and pictures included | `panels` `file` tab | Opens the file in a tab beside the chat. An HTML page's relatively linked stylesheets, scripts, pictures and media load and redraw on change; the page runs sandboxed, so run-time fetches and module imports, links between pages, storage, forms, pop-ups and what a stylesheet loads itself (`url()`, `@import`) need hosting |
| A multi-file directory | `hosting` action `mount` | Publishes a workspace directory at `/__files__/<id>/`, read live from disk on every request |
| A process that keeps running | `hosting` action `host-app` | Registers a supervised child process, optionally with a stable public address |
| An address that already answers | `preview_url` | Opens it in the pane and hosts nothing |

Arc apps, small web apps the operator places as a Page, a Side panel or a Dashboard tile, are a different thing from `host-app`'s managed apps: see [Arc apps](apps.md).

`preview_url` probes the target first for `X-Frame-Options` and a restrictive `frame-ancestors` directive, because a browser blocks those embeds with no error the operator can act on. The assistant drives all four, which is why a site appears beside the conversation without anyone visiting a page.

## One route, no new ingress

The runtime registers `/__files__` in `runtime/src/gateway/player-one-http/routes.ts` with `auth: "plugin"` rather than `auth: "gateway"`, so the bearer token is not enforced on it. `serveFileHttpHandler` in `runtime/src/agents/tools/serve-file.ts` matches `/__files__/<token>[/<rest>]` and offers the token to `tryServeMountedSite` first; anything that is not a site mount falls through to the ephemeral store `serve_file` owns.

Reusing that route is the design decision worth knowing. Every deployment already routes `/__files__` to the runtime, so a published site needs no ingress rule and no second listener; the one extra address is the instance's content host, below. The cost is that a page lives under a path prefix rather than at a domain root, which gives agents their one rule: every `href`, `src`, `import` and `fetch` must be relative, since a leading slash resolves past the mount and answers 404.

Serving is plain: a request without the trailing slash is redirected, a directory serves its `index.html`, the resolved path must stay inside the mounted directory, and files are read from the workspace on every request rather than built or copied. Pass `workspaceId` with a `url` tab and the pane reloads the page when its file, or a stylesheet, script or picture it links, changes in the workspace, so an agent's edit appears without anyone refreshing. `panels.get` tells the owner's own page which folder the site serves, which is how the pane knows those files; what a page loads at run time or from a stylesheet is not among them.

## An origin of its own

The operator UI keeps the device's signing identity, private key included, in its origin's local storage, so a page the agent wrote must never run on that origin. `PLAYER_ONE_CONTENT_URL` gives the instance a second address, a hostname on the user-content domain, and `runtime/src/gateway/content-origin.ts` decides every request by its `Host` header:

| The request | What happens |
|---|---|
| On the content host | `/__files__/` is served as written, storage and cookies included; every other path, and any WebSocket, answers 404 from the gateway, so the gateway's UI and API are never reachable there (the front door must send that host to the gateway alone, below) |
| On any other host, with a content address set | A mount, or an inline `serve_file` file whose type is not known to be inert, answers 307 to the same path and query on the content host, so old links keep working. Pictures other than SVG, sound, video, fonts, PDFs, text, JSON, scripts and styles are served on either host, since a hosted page shows them by their root-relative link; a download, a backup part among them, is never answered on the content host |
| With no content address | The same pages are served on the UI's host under `Content-Security-Policy: sandbox` without `allow-same-origin`. The browser gives the page an opaque origin in the pane's frame and in a tab of its own alike, so it cannot read the UI's storage |

A sandboxed page loses its own storage and cookies, which an opaque origin does not have; the mount result says `sandboxed: true` so the agent keeps that state itself. Its fetches and module scripts reach the mount cross-origin, so the mount's files carry `Access-Control-Allow-Origin: *` there (they are readable by anyone with the link already), and the post bridge answers the shim's preflight and takes `Origin: null`, still requiring the post token. The type decides by what is known to be inert, never by what is known to be a page, because a serve's type is the agent's own string and a browser reads `text/plain, text/html` as HTML: HTML, every XML type, and anything unknown or malformed counts as a page. A content address that is not an http(s) origin, that is the instance's own public address, that is a loopback address (the operator socket's origin check admits a loopback page origin from a local client), or that is set on an instance with no public address (`PLAYER_ONE_PUBLIC_URL`) to tell the two apart, reads as none, so a mistake leaves pages sandboxed rather than unprotected. Use a hostname on a domain of its own (the user-content domain): a sibling of the UI's hostname keeps storage apart, which is what holds the key, but shares the UI's site for cookies and `SameSite`. Behind a proxy, the content host's requests must arrive with their own `Host` header (Envoy and Traefik keep it by default).

Every front door sends the whole content host to the gateway and never to the UI, whose bundle would otherwise load on the origin agent pages share. Compose does it with the `content` router and `PLAYER_ONE_CONTENT_HOST` (`deploy/docker-compose.yml`). A bare-metal host whose proxy sends everything to the gateway, as mai's does, needs only a router for the content host to the same gateway; one with a UI catch-all needs that router above it. A Kubernetes tenant needs an `HTTPRoute` for its content hostname with `/__files__` to the runtime's port 18789 alone, a listener and certificate for the wildcard, and `PLAYER_ONE_CONTENT_URL` in the tenant's secret (the platform repo). A front that rewrites `Host` to the gateway's own address makes the gate fail closed: content requests look like the UI's host and are redirected to themselves.

The chat embeds an `<iframe>` from an agent's reply with `allow-same-origin` only when its source is another site, or a hosted site, which the rules above already keep off the UI's origin; any other source on the UI's own site gets an opaque origin (`ui/src/lib/chat-embed-sandbox.ts`).

Since the pane can no longer reach into the page, the server adds what the pane used to: a device-width viewport tag when the page has none, and one line that posts the page's path to the window framing it, which is how a page tab still tells the agent where the person moved (`host-site-page-head.ts`).

## What is temporary and what is permanent

A mount is a row in one registry, `site-mounts.json` in the runtime state directory (`~/.1p` on a fresh install). The registry persists, so a static mount serves again after a restart.

| Action | Effect |
|---|---|
| `mount` | Writes a `static` entry with a fresh id. Requires `manage` access on the workspace |
| `ttlMinutes` on `mount` | Sets `expiresAt`. The entry is dropped on the first lookup after it, and pruned by `list` |
| `promote` | Sets `permanent: true` and deletes `expiresAt`: the operator wants it kept |
| `host-app` | Permanent by construction: a supervised process, autostarted on boot |
| `unmount` | Removes either kind, stopping the process and releasing any public allocation |
| `ack-migration` | Dismisses the one-time legacy-sites alert |

The skills that drive the tool ask one question before hosting anything: permanent, or testing for now. That is a decision about intent rather than about storage. A static mount already survives a restart; `promote` records the answer and exempts the entry from TTL pruning. What does not survive a restart is a dev server started outside `host-app`, which nothing tracks. An expired or removed mount answers a plain-text not-found body, which the pane recognises and closes on.

Entries written before permanent hosting existed carry no `kind`. The first `list` after upgrading carries a `migration` block with the count and guidance to promote the ones worth keeping. `ack-migration` stamps them `static` and writes a marker file beside the registry, which stops the alert for good. A fresh install never sees it: an empty registry marks itself migrated.

## Managed apps

`host-app` takes `argv` (or a `command` string split on whitespace), an optional `port`, extra non-secret `env`, and `public`. Durable intent lives in the registry; the pid, a 300-line log buffer and the respawn timer live only in memory, which is why `hosting logs` shows recent output rather than history.

Supervision is capped so a broken site cannot occupy the machine: five rapid crashes in a ten-minute window, jittered backoff from one second to thirty, and a counter that a minute of uptime resets and that persists across restarts. An app that exhausts the cap is marked `failed`, its owner is told, and it stays down until someone restarts it. On boot, `reconcileHostApps` relaunches every permanent app that is neither stopped nor failed.

Omitting `port` registers a background service: supervised and autostarted like a server, but with no HTTP surface and so no address. `public: true` requires a port and asks the platform for an address. It needs the installation configured against the platform API; without that the app still runs on the runtime host port and the result says why no address was minted. A site is a binding (the platform repo ADR-056), which a person can rename, add their own domain beside, turn off or remove in the dashboard. On each boot the reconcile (`host-app/player-one-admin-binding.ts`) finds the binding by its id, records the name it has now, and moves it to the app's port with `POST /api/sidecar/sites/{port}/move` when the port differs, so ids, a person's domains and history are kept; it never deletes a binding and makes it again. A binding a person turned off stays off and one they removed is not made again (2026-11-26), recorded as `personChange`; a failed move flags `notRouting`, and a platform that could not be read flags `unchecked`: the site was not touched, so `list` says the address was not checked rather than that it is down. `list` reads each binding from the platform by id at that moment (its current name, on or off state, status and the app's other addresses), so a change since the last boot shows at once; when the platform does not answer within three seconds it shows the record of the last boot and says so (`publicUrlAsOf`). `unmount` stops the site, which removes every address on the port, a person's own domain included, and names them in `publicAddressesRemoved`; when it could not read them first, a `publicAllocationWarnings` line says the list may be short. A custom domain is not a runtime operation at all: it is arranged from the customer's account on 1p.dev, and the shipped skill hands that step back.

## Pages that post back

Interactive wiring is on by default for a `mount`, and skipped by `interactive: false` or by a registration that captured no session key. With it on, the entry stores a second secret and the `sessionKey` of the agent that made the mount, and the route serves two paths that never touch disk:

- `GET /__files__/<id>/__1p.js`: the shim, generated per mount with the post token in a module-local variable rather than on the object. It defines `window.PlayerOne` with `message(text, data)`, `reply(text, data)` and the raw `post({ kind, text, data })`.
- `POST /__files__/<id>/__post__`: the receiving end, and the only path on the mount that accepts POST.

A post must reach a mount that has wiring, come from the same origin, carry the matching `X-Player-One-Post-Token` (compared in constant time), stay under 256 KB, parse as JSON and name `kind` as `message` or `reply`. Each failure has its own status code.

The two kinds share a transport and differ in framing. `message` lands as a plain user turn, with any `data` appended as a fenced JSON block under a `[data from page]` line. `reply` is prefixed with a `[[e:web-page-reply mount=<id>]]` marker, so an agent can tell an answer to a question it asked from a spontaneous click.

Delivery goes through `runtime.subagent.run` against the stored session key, with `deliver: false` and an idempotency key. HTTP handlers run outside a request scope, so the in-process backend is tried first and a loopback connection into the runtime is the fallback. Multipart uploads are not supported: a small file goes as base64 in `data`, anything larger is written to the workspace and pointed at.

## The privacy model

The identifier in the address is the only thing guarding a mount. It is 128 bits of randomness, the route requires no runtime authentication, and nothing else is checked on a GET: anyone holding the link can open the page until the mount expires or is removed.

That is a deliberate trade, and the runtime compensates by making sure the operator is told. `HOSTED_LINK_PRIVACY_NOTICE`, exported from `runtime/src/agents/tools/host-site.ts`, rides in a `notice` field on every result that hands back an address: `mount`, `promote`, a non-empty `list`, and `host-app` when a public address was minted. Results with no address omit it. The sentence travels with the address by design, so a link cannot be passed on without saying what it is.

The post path is guarded more tightly, needing the second secret and a request from the page's own origin (the opaque origin of a sandboxed page counts), and it reaches one session only, so a leaked URL is not a route into another conversation. Two things the model does not cover. The agent that mounts a directory also writes the JavaScript in it, so a page built from untrusted content needs sanitising. And tool access is separate from link access: `mount`, `promote`, `stop`, `restart` and `unmount` need `manage` on the workspace, while `list` and `logs` need `use` and hide what the caller cannot see.

## The rules agents carry

Every ordinary and sandboxed agent carries the install guard, `nano-guard`, as a force-loaded skill: decline harmful material (abuse or exploitation material, non-consensual intimate imagery, malware, phishing kits, tools for attacking other people's systems), check free space with `storage-preflight` before an install or a large download and ask when it is short, name a suspected illegal upload and ask rather than open or delete it, and keep retries to an external service few and bounded. It is deliberately gentle, because it is what a self-hosted install runs. A host that needs stricter rules, or rules that exist only because the install is hosted, ships them in its operator package: it replaces `nano-guard` with its own copy and adds its own `nano-*` skills through the manifest's `forceLoad` ([operator extensions](../runtime/plugins-and-extensions.md#operator-extensions)).

`storage-preflight` is the disk preflight before an install, a download of unknown size, an extraction or a bulk write. It refuses unless measured free space, minus a credible peak, clears all three of 2 GiB, 1% of the filesystem and 25% of that peak.

None of this is enforced by the route, which serves whatever the agent wrote into the workspace.

## Related

- [Workspaces and cloud sync](workspaces.md)
- [Web UI architecture](../ui/README.md)
- [Tools and tool policy](../runtime/tools.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Skills mechanism](../runtime/skills.md)
- [Resource awareness](resources.md)
- [The preview pane](https://docs.1p.dev/parts/preview-pane/), the customer page this explains
- [A website built beside you](https://docs.1p.dev/recipes/website/), the recipe it comes from
