# E2E tests

Playwright runs against the Vite dev server. By default it starts its own HTTP server on `PORT` (3248 by default); pass `PLAYWRIGHT_NO_WEB_SERVER=1` if you already have one running.

## First-time setup

```sh
npm ci --legacy-peer-deps  # installs the locked UI and Playwright dependencies
```

On macOS, download the pinned Chromium build:

```sh
npm run e2e:install
```

On WSL or Linux, install Chromium and its required operating-system packages. This may ask for `sudo`:

```sh
npx playwright install --with-deps chromium
```

## Run

```sh
npm run e2e                                    # all tests on every project
npm run e2e:desktop                            # chromium @ Desktop Chrome only
npm run e2e:mobile                             # chromium @ 430x932 only
npm run e2e -- app-shell.spec.ts               # one file
npm run e2e -- --ui                            # interactive UI mode
npm run e2e -- --debug                         # step through in a real browser

# Against an already-running dev server:
PLAYWRIGHT_BASE_URL=http://localhost:3249 PLAYWRIGHT_NO_WEB_SERVER=1 npm run e2e

# With a live gateway (unlocks the composer + mobile-pages tests):
PLAYWRIGHT_GATEWAY_URL=wss://your.gateway/ws PLAYWRIGHT_GATEWAY_TOKEN=xxx npm run e2e
```

## Projects

`playwright.config.ts` defines two projects:

- **`chromium`** — Desktop Chrome viewport. Default for desktop-shaped
  tests.
- **`mobile`** — iPhone 14 Pro Max profile pinned to a 430x932 viewport.
  Mirrors what the operator sees on the phone screenshots we get bug
  reports from.

Tests opt into a specific project with `test.use({ project: "mobile" })`.
Specs that don't pin a project run against `chromium`.

## Test files

- **`app-shell.spec.ts`** — gateway-agnostic desktop smoke. Verifies the
  React app boots, the brand wordmark renders, and the Connect-to-Gateway
  form is interactive. If this breaks, nothing else works either.

- **`composer.spec.ts`** — composer behavior. Skipped unless
  `PLAYWRIGHT_GATEWAY_URL` + `PLAYWRIGHT_GATEWAY_TOKEN` are set. Tests
  the textarea renders, accepts input, and doesn't drop keystrokes
  under multi-line load (regression test for the per-keystroke
  re-render fix).

- **`mobile-shell.spec.ts`** — gateway-agnostic mobile smoke at 430x932.
  Catches the patterns we keep hand-fixing: elements overflowing the
  viewport right edge, the topbar logo disappearing, console errors
  on boot. Runs anywhere.

- **`mobile-thread-bands.spec.ts`**: gateway-agnostic geometry of the chat thread on a phone (DECISIONS 97 in `planning/ui-cards/`), on the shell-phone gallery (`dev-cards/gallery-shell-phone.html`: the real Thread in a stand-in shell). At 320, 375, 390 and 430 wide, light and dark, with the composer idle and with a draft and the keyboard up: nothing in the thread under the chat controls at any scroll position, nothing under the "Start of reply" or jump pills at the thread's end, every reply footer whole with no tab stop that shows nothing (a long model name cut with an ellipsis, the input always shown, an older reply's narrower line), and at 1280 the desktop's floating controls and full footer as before. Runs anywhere.

- **`mobile-pages.spec.ts`** — gateway-gated mobile checks for the
  surfaces that have produced the most operator bug reports: Memories
  stat-tile collisions, Alerts/Channels rows pushing buttons off-screen,
  topbar logo/avatar visibility, bottom-tab-bar tap targets, composer
  not hidden by the tab bar. Skipped without runtime env vars.

  **Device-pairing caveat**: even with `PLAYWRIGHT_GATEWAY_URL` +
  `PLAYWRIGHT_GATEWAY_TOKEN` set, the runtime will land the test browser
  on a "Device Pairing Required" screen — it stamps each browser/profile
  with a per-device identity and waits for approval. Two options to
  unblock these tests locally:

  1. **Approve from the CLI before running**: `oclaw devices approve --latest`
     after the first test run creates the pairing request.
  2. **Preload an approved device identity** into localStorage in
     `beforeEach`. The keys are `oc:device-identity` and the matching
     token store — see `ui/src/gateway/device-identity.ts` for the shape.
     Once you've got a working approved identity from a real browser
     session, you can dump it into a test fixture.

  Until one of those is wired up in the test setup, the gated tests
  exit at the pairing screen even with the right env vars.

- **`a2a-pairing.spec.ts`** — the whole agent-sharing journey through the
  Agent Sharing page, between two real instances. Boots a full-boot pair with
  `runtime/test/a2a/pairing-ui-journey.harness.ts`, mints a bootstrap token per
  browser context, then publishes on one side, asks on the other, reads the code
  out of one browser and types it into the other, gets it wrong once, gets it
  right, is told the other side approved WITHOUT anything being imported,
  confirms on the asking side that the code was accepted, checks the roster
  badge and revokes. That confirmation is a person's act since the key-binding
  review: the page polls and reports, and only a press finishes the import. Screenshots land in
  `test-results/a2a/` in journey order. Opt-in, because it costs two runtimes
  (~80s and ~800 MB each):

  ```sh
  # its own dev server, so it cannot land on the one pointed at mai
  VITE_NO_HTTPS=1 npm run dev -- --port 3251 --strictPort &

  PLAYWRIGHT_A2A=1 PLAYWRIGHT_NO_WEB_SERVER=1 \
  PLAYWRIGHT_BASE_URL=http://localhost:3251 \
  npm run e2e -- a2a-pairing.spec.ts
  ```

  Hold the shared `test-runner` lock around it. To iterate on the browser half
  without paying for a boot each time, start the harness yourself and point the
  spec at its descriptor:

  ```sh
  node ../runtime/node_modules/tsx/dist/cli.mjs \
    ../runtime/test/a2a/pairing-ui-journey.harness.ts /tmp/a2a-instances.json &
  A2A_INSTANCES_JSON=/tmp/a2a-instances.json PLAYWRIGHT_A2A=1 ... npm run e2e -- a2a-pairing.spec.ts
  ```

  **The browser is authenticated with a minted bootstrap token, not the shared
  token.** The UI never sends `config.token` on the socket -- it presents a
  stored device token or a bootstrap token and nothing else -- so seeding the
  shared token gets `AUTH_TOKEN_MISSING`. The spec mints one per context from
  `POST /__jobs__/device-bootstrap/issue` (shared-token-only, single use, 600s)
  and seeds it as `bootstrapToken`; pairing with one is auto-approved. The whole
  reasoning is in `planning/testing/browser-route-for-ui-verification.md`.

- **`ws-hot-path.spec.ts`** — the websocket hot path, pinned on the wire.
  Records every RPC the app makes on connect, on a warm in-app chat open
  and on a cold page load of a chat URL (`ws-recorder.ts` wraps
  `WebSocket` inside the page), and compares methods, counts and response
  sizes to `ws-hot-path.baseline.json`. Fails on a method that joins the
  hot path, a response over 1.5x its recorded size, any response over
  128 KiB, or a fetch that starts repeating. Opt-in, because it needs a
  live UI over a live runtime:

  ```sh
  PLAYWRIGHT_WS_HOT_PATH=1 PLAYWRIGHT_NO_WEB_SERVER=1 \
  PLAYWRIGHT_BASE_URL=https://localhost:3248 npm run e2e -- ws-hot-path.spec.ts
  ```

  The baseline is shaped by the instance it was recorded on (the local
  Vite on :3248 talks to the dev box); record and assert against the same
  one. `PLAYER_ONE_USER` + `PLAYER_ONE_PASS` if the sign-in form appears,
  `PLAYWRIGHT_WS_CHAT_PATH` to pick the chat. After a deliberate change to
  the hot path, re-record with `UPDATE_WS_BASELINE=1` (merges: union of
  methods, max of counts and sizes, so repeat runs widen the baseline over
  timing jitter) or `UPDATE_WS_BASELINE=replace` (overwrites, which is how a
  method that left the hot path stops being allowed back), and say in the
  commit what moved and why: the baseline is the contract, a re-record is a
  decision. The full per-method report and the raw frames are attached to
  the test result.

## Not yet covered

- **Agent-to-agent handoff** (`HandoffCard` / `SubagentInlineTranscript`).
  Needs a runtime with at least two agents wired up so a parent can
  spawn a subagent via `oc_sessions_spawn` and we can watch the inline
  transcript stream. The plumbing is there in `composer.spec.ts`'s
  beforeEach -- just add a test that submits a "/spawn ..." message and
  waits for the handoff card to mount + stream tokens.

- **Forge gallery bootstrap race.** The `?forge=gallery` URL path
  produced a blank canvas before we landed the launcher-opens-when-
  forge-state-active fix. A mobile-pages test that visits a known
  forge agent and asserts the gallery cards render would catch
  regressions of the race.
