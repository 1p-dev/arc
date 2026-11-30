# UI assets from a CDN

The web UI's build files under `/assets/` can be served from another host, such as a CDN shared by several installations. Only the host changes; the path stays the same. With the asset origin `https://assets.example.com`, `https://arc.example.com/assets/vendor-react-d3XmftN4.js` becomes `https://assets.example.com/assets/vendor-react-d3XmftN4.js`.

Every file under `/assets/` has a content hash in its name, so one cache can serve every installation on the same build, and a new build brings new names instead of stale copies. The page itself (`index.html`), the service worker, the web manifest, the branding icons and everything the runtime answers stay on the installation.

## Setting it

Set either of these to an origin:

| Where | Name |
| --- | --- |
| Environment | `PLAYER_ONE_UI_ASSET_ORIGIN` |
| `1p.json` | `gateway.controlUi.assetOrigin` |

The environment wins when both are set. A change takes effect when the gateway restarts.

The environment variable must come from the process's own environment: the container's, the service unit's or the shell that starts the gateway. A value that only the state directory's `.env` supplies is ignored, and the log says so once at start (`evt=ui-asset-origin-from-dotenv-ignored`); the config key still applies. Agents cannot write that `.env` with their file tools or their shell.

Both are the operator's alone. The asset origin decides which code runs in the operator's own browser, as `gateway.controlUi.root` does, so an agent's config write (`site_admin`, or the config methods) that sets, changes or removes either key is refused under every mode, with no confirm step that could allow it.

The value is an origin alone: `https://`, a host name and an optional port, with nothing after it, not even a trailing slash, and in lower case. `https://assets.example.com` and `https://assets.example.com:8443` are accepted. `http://assets.example.com`, `https://assets.example.com/`, `https://assets.example.com/assets` and `https://Assets.example.com` are not. A value that is not accepted is ignored, and the gateway log says so once at start (`evt=ui-asset-origin-invalid`, naming where the value came from). An invalid environment value turns the feature off: the gateway does not fall back to the config's value.

Unset, the UI is served exactly as before: the same `index.html`, the same Content-Security-Policy and the same ETag.

## The check

The gateway uses the origin only once the origin serves this build. At start, and every five minutes after, it fetches the build's entry script (the `/assets/index-<hash>.js` named in `index.html`) with a `GET` and an `Origin` header. The origin passes when the answer is:

- `200` (a redirect is not followed);
- a JavaScript `Content-Type`;
- `Access-Control-Allow-Origin: *`, or the request's own `Origin` echoed back;
- byte for byte the gateway's own copy of that file (its SHA-256 is compared).

Until the first check passes, and whenever a later one fails, the gateway serves the UI's files itself and logs why (`evt=ui-asset-origin-fallback`, with the reason). When a check passes again it says so (`evt=ui-asset-origin-active`). Each state is logged once when it changes, not on every check. A CDN that is down, holds another build, holds a different file under the same name or answers without CORS therefore never breaks the UI; it only loses the speed it would have added.

## What changes in the page

When the origin is in use, the gateway changes the page as it sends it:

- Every `src="/assets/…"` and `href="/assets/…"` in `index.html`'s tags points at the origin. Inline scripts, style blocks and comments are left as they are, so the inline-script hashes in the policy do not move.
- The entry script, the `modulepreload` links and the stylesheet links carry `integrity="sha256-…"` (and `crossorigin`), the digest of the gateway's own copy of each file, so a file the origin swapped is refused by the browser. Lazy-loaded chunks are fetched by the application's code, not by a tag, and carry no integrity; the check on the entry script is what stands for them.
- The Content-Security-Policy lists `<origin>/assets/` in `script-src`, `style-src`, `font-src`, `connect-src` and `media-src`: that path and below only, nothing else on the host. `img-src` already allows any `https:` source.
- The ETag differs from the unchanged page's, so a browser never revalidates a copy that points at the origin under a policy that does not list it, or the other way round.

The build resolves every other URL for its own files from the file that asks for it, so lazy-loaded chunks, stylesheets, fonts and images all follow the entry script to the origin. A browser refuses to start a worker from another origin, so the UI starts its workers through a small `blob:` module that imports the script from the origin. The 3D viewer's libraries load from the installation itself.

## The UI image

Where the web UI is served by the UI image's nginx rather than by the gateway, the image reads the same `PLAYER_ONE_UI_ASSET_ORIGIN` when its container starts. Nothing about an origin is built into the image, so one image serves every installation, each with its own origin or none.

At start, a script in the image (`/docker-entrypoint.d/40-player-one-ui-asset-origin.sh`) checks the value and the origin as the gateway does: it fetches the entry script, reading at most 16 MB of it, and compares its SHA-256 with the one the build recorded, and the shell it writes carries the same `integrity` attributes. It asks once, at start: a restart or a roll asks again. When the check passes, it writes the rewritten `index.html` and two small switch files into `/tmp/player-one-ui`, and nginx serves the page and the policy from there. It writes nowhere else, so the image's own folders may be read-only. When the value is unset, invalid or the check fails, it writes nothing and nginx serves exactly what it served before. It logs one line, starting `player-one-ui-asset-origin:`, that says which and why. It never stops the container from starting.

## What the CDN must send

The CDN serves the same files as the installation's own `/assets/`, by the same paths, with these headers on every file, fonts included:

| Header | Value | Why |
| --- | --- | --- |
| `Access-Control-Allow-Origin` | `*` | The page loads its scripts and stylesheets with `crossorigin`, and fonts are always fetched with CORS. The files are public and the same for everyone. |
| `Cache-Control` | `public, max-age=31536000, immutable` | Every name holds a content hash, so a file never changes under its name. |
| `Content-Type` | the file's own (`text/javascript` for `.js`, `text/css`, `font/woff2` and so on) | A browser refuses a module script served with any other type. |

The CDN sets no cookies and needs no credentials: the browser sends none to it.

## Player One's CDN

Player One's hosted installations use one asset origin, `https://ui-edge.1p.dev`, an R2 bucket named `ui-edge` behind it, for every environment (Dmitry's team, 30 Nov 2026). Every name under `/assets/` holds a content hash, so one bucket holds every version for test and production alike. The platform sets `PLAYER_ONE_UI_ASSET_ORIGIN` on its shared UI Deployments.

Arc's own UI builds fill it. When `ui-build.yml` publishes an image, its `ui-assets-cdn` job copies that image's `/assets/`, taken from the published image by its digest, into each bucket named in the repository variable `UI_ASSETS_BUCKET` (space- or comma-separated; today `ui-edge`), with `scripts/ci/ui-assets-to-cdn.sh`. The copy only adds (`rclone copy --ignore-existing`), sets the `Cache-Control` above on every file and the `Content-Type` from the extension, and leaves out the `.br` and `.gz` copies nginx serves, since the CDN compresses for itself. Before copying it checks that every `/assets/` file `index.html` names is there and that the entry script is the one the image's start check expects. The bucket's CORS policy (`GET` and `HEAD` from `*`) sends `Access-Control-Allow-Origin`.

The copy needs the repository variables `UI_ASSETS_BUCKET` and `UI_ASSETS_R2_ENDPOINT` and the secrets `UI_ASSETS_R2_ACCESS_KEY_ID` and `UI_ASSETS_R2_SECRET_ACCESS_KEY`, an R2 token with Object Read & Write on the bucket(s). Without them the job warns and ends green; a failed copy leaves the release published and green (`continue-on-error`), and the UI serves its own files until the CDN has them.

The R2 token is a publishing credential, so the copy never runs on the build box: `ui-assets-cdn` is its own job on GitHub's `ubuntu-24.04`, after the box job that built and pushed the image, and `ui-assets-backfill.yml` is hosted too. They are the only jobs given the R2 secrets; `runtime/src/scripts/ci-workflow-runners.test.ts` names them and fails any other job that names the secrets or reads every secret at once. `ui-assets-cdn` runs only while the repository variable `UI_ASSETS_CDN_HOSTED` is `true`, and the backfill only while its own `UI_ASSETS_BACKFILL_HOSTED` is `true`, so turning on the release copy never arms a backfill. `ui-assets-backfill.yml`, run by hand with a list of tags, copies versions that were published before the step existed or whose copy failed. The step's test: `bash scripts/ci/ui-assets-to-cdn.test.sh`.

## Related

- [Self-hosting](self-hosting.md)
- [Environment variables](../reference/environment.md)
- [Configuration reference](../reference/configuration.md)
