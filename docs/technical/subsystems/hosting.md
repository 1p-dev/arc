# Hosting and interactive pages

This page explains how [The preview pane](https://docs.1p.dev/parts/preview-pane/) shows a running site, and what happens underneath [A website built beside you](https://docs.1p.dev/recipes/website/).

Four tools put something in front of the operator, and they are not interchangeable.

| The output | Tool | What it does |
|---|---|---|
| One workspace file, an HTML page with its own CSS, JS and pictures included | `panels` `file` tab | Opens the file in a tab beside the chat. An HTML page's relatively linked stylesheets, scripts, pictures and media load and redraw on change; the page runs sandboxed, so run-time fetches and module imports, links between pages, storage, forms, pop-ups and what a stylesheet loads itself (`url()`, `@import`) need hosting |
| A multi-file directory | `hosting` action `mount` | Publishes a workspace directory at `/__files__/<id>/`, read live from disk on every request |
| A process that keeps running | `hosting` action `host-app` | Registers a supervised child process, optionally with a stable public address |
| An address that already answers | `preview_url` | Opens it in the pane and hosts nothing |

`preview_url` probes the target first for `X-Frame-Options` and a restrictive `frame-ancestors` directive, because a browser blocks those embeds with no error the operator can act on. The assistant drives all four, which is why a site appears beside the conversation without anyone visiting a page.

## One route, no new ingress

The runtime registers `/__files__` in `runtime/src/gateway/player-one-http/routes.ts` with `auth: "plugin"` rather than `auth: "gateway"`, so the bearer token is not enforced on it. `serveFileHttpHandler` in `runtime/src/agents/tools/serve-file.ts` matches `/__files__/<token>[/<rest>]` and offers the token to `tryServeMountedSite` first; anything that is not a site mount falls through to the ephemeral store `serve_file` owns.

Reusing that route is the design decision worth knowing. Every deployment already routes `/__files__` to the runtime, so a published site needs no ingress rule, no second listener and no DNS. The cost is that a page lives under a path prefix rather than at a domain root, which gives agents their one rule: every `href`, `src`, `import` and `fetch` must be relative, since a leading slash resolves past the mount and answers 404.

Serving is plain: a request without the trailing slash is redirected, a directory serves its `index.html`, the resolved path must stay inside the mounted directory, and files are read from the workspace on every request rather than built or copied. Pass `workspaceId` to `preview_url` and the pane subscribes to `workspace.files.updated` and reloads the iframe itself, so an agent's edit appears without anyone refreshing.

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

Omitting `port` registers a background service: supervised and autostarted like a server, but with no HTTP surface and so no address. `public: true` requires a port and asks the platform for a stable address that re-points at the new port on each boot. It needs the installation configured against the platform API; without that the app still runs on the runtime host port and the result says why no address was minted. A failed re-bind keeps the address and flags it `notRouting`, which `list` reports rather than showing a working URL. A custom domain is not a runtime operation at all: it is arranged from the customer's account on 1p.dev, and the shipped skill hands that step back.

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

The post path is guarded more tightly, needing the second secret and a same-origin request, and it reaches one session only, so a leaked URL is not a route into another conversation. Two things the model does not cover. The agent that mounts a directory also writes the JavaScript in it, so a page built from untrusted content needs sanitising. And tool access is separate from link access: `mount`, `promote`, `stop`, `restart` and `unmount` need `manage` on the workspace, while `list` and `logs` need `use` and hide what the caller cannot see.

## The rules agents carry

Every ordinary and sandboxed agent carries two prompt-layer guards. `nano-guard` holds the rules every install keeps: refuse illegal or abusive material, run the disk preflight before installs and large downloads, name a suspected illegal upload and ask rather than open or delete it, and never hammer an external service. `nano-hosting` adds the rules that exist because the install is hosted, and reaches its detail through `hosting-data-policy`.

`hosting-data-policy` classifies personal data by who it is about: the operator's own is allowed, ordinary data about correspondents in an authorised mailbox is expected, and systematic processing of external clients' data needs one confirmation, then remembered. Its absolute stops are refusals rather than questions: health information about the people a business serves, card data, unlawful material, harmful infrastructure, plaintext secrets, bulk third-party data, and use of the installation as a mirror or a relay.

`storage-preflight` is the disk preflight before an install, a download of unknown size, an extraction or a bulk write. It refuses unless measured free space, minus a credible peak, clears all three of 2 GiB, 1% of the filesystem and 25% of that peak.

Neither is enforced by the route, which serves whatever the agent wrote into the workspace.

## Related

- [Workspaces and cloud sync](workspaces.md)
- [Web UI architecture](../ui/README.md)
- [Tools and tool policy](../runtime/tools.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Skills mechanism](../runtime/skills.md)
- [Resource awareness](resources.md)
- [The preview pane](https://docs.1p.dev/parts/preview-pane/), the customer page this explains
- [A website built beside you](https://docs.1p.dev/recipes/website/), the recipe it comes from
