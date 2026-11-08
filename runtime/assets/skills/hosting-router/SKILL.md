---
name: hosting-router
description: "Routes put it on the internet, make it reachable and give it a public URL to the one skill that owns the lane. Use whenever the operator says host, deploy, publish, put online, go live, public link, public URL or custom domain. The first split is a new publish versus a hosted site that is down."
tier: core
tags: [hosting, deploy, publish, routing, map, site, app, url, domain, online, runtime, host, public, go-live, gateway]
metadata:
  player-one:
    emoji: "🌐"
    always: false
    summary: "Map for putting something on the internet or showing web output: host, deploy, publish, go live, a public URL or link to share, keep an app running, managing a hosted site, a custom domain (handed back to the operator), a daemon in the background or at boot, a temporary tunnel to a port, and whether built HTML goes in a panel tab, a static mount or host-app. Names the one skill that owns each lane (website-builder, gateway-hosting, interactive-page, background-services, cloudflare-quick-tunnel) and sends a hosted site that is down to heal-hosting. Holds no steps."
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The map for putting something on the internet. Load-on-demand router (not force-loaded), reached from common-router.
---

# Hosting Router — put something on the internet

A thin map. When a request is about hosting, publishing, or deploying something so it is reachable, this names the one skill that owns it. Load that skill with `skills_load` and stop here; this router holds none of their steps. Hosting is a tool (`hosting`, formerly named `host_site`) driven by several skills, which is why this map exists.

## First split: a new publish, or a broken host?

If something already hosted is **down** -- the public link 404s after a restart, the app won't stay up, the page is unreachable -- that is recovery, not a fresh host. Load `heal-hosting` and stop. Everything below is for a **new** publish.

## Which skill owns what

| The request | Load |
|---|---|
| "Host this", "give me a public URL", "put my app online", and the keep-it-running-vs-just-testing decision | `website-builder` |
| Manage a hosted site: list, logs, stop, restart, unmount. A custom domain is not self-service: the `hosting` tool has no domain action, so it is handed back to the operator (`gateway-hosting` covers the hand-off) | `gateway-hosting` |
| A page that must post results back into the chat (picker, form, dropzone) -- not a public site | `interactive-page` |
| An already-hosted site is down / 404s after a restart / won't stay up | `heal-hosting` |
| A daemon with no web page -- "run this in the background", "start at boot", a sync agent or userspace VPN (e.g. Tailscale) | `background-services` |
| A temporary public address for a port on a machine that has none (a paired computer, a box behind NAT): a local model, SSH or another TCP port, a webhook receiver for an afternoon | `cloudflare-quick-tunnel` |

Whatever you host, record it in `nano-services` (the registry) so health checks can find it.

## Not hosting (fence these out)

- "Where's my X page in the platform UI?" -> a deep-link to an existing page, `web-ui-pages`. Nothing is being published.
- "How does Player One itself deploy / update?" -> `player-one-deploy`, a platform explainer. Never the path for hosting the operator's own app.

## Pick the method by the output's SHAPE

Before showing or hosting web output (especially a coding harness's), inspect what was made:

- **An HTML file, alone or with its own CSS, JS and pictures beside it** → a `panels` `file` tab. No hosting and no question first.
- **A static site with scripts that fetch or `import` other files at run time, pages that link to each other, browser storage, forms or pop-ups, results posted back into chat (`interactive-page`), or a link to share** → **`hosting` static mount on the folder** + a `panels` `url` tab on the mount. A `file` tab runs the page sandboxed.
- **Framework / running server** (Vite, Next, a dev/build server) → `hosting` `host-app` + a `panels` `url` tab.

`website-builder` has the full steps; load it for anything past a one-file preview.

## One disambiguation

A `hosting` static mount is temporary until it is **promoted**; a running server needs **host-app** to stay alive across restarts. `website-builder` owns that permanent-vs-testing decision -- load it and follow it rather than improvising shell.
