# E2E tests

Playwright runs against the Vite dev server. By default it starts its own
dev server; pass `PLAYWRIGHT_NO_WEB_SERVER=1` if you already have one
running on `PORT` (default 3248) and want to reuse it.

## First-time setup

```sh
npm install                # installs @playwright/test as devDep
npm run e2e:install        # downloads chromium binary (~90 MiB)
```

## Run

```sh
npm run e2e                                    # all tests, auto-starts dev server
npm run e2e -- app-shell.spec.ts               # one file
npm run e2e -- --ui                            # interactive UI mode
npm run e2e -- --debug                         # step through in a real browser

# Against an already-running dev server:
PLAYWRIGHT_BASE_URL=http://localhost:3249 PLAYWRIGHT_NO_WEB_SERVER=1 npm run e2e

# With a live gateway (unlocks the composer tests):
PLAYWRIGHT_GATEWAY_URL=wss://your.gateway/ws PLAYWRIGHT_GATEWAY_TOKEN=xxx npm run e2e
```

## Test files

- **`app-shell.spec.ts`** — gateway-agnostic smoke test. Verifies the
  React app boots, the brand wordmark renders, and the Connect-to-Gateway
  form is interactive. Runs anywhere. If this breaks, nothing else
  works either.

- **`composer.spec.ts`** — composer behavior tests. Skipped unless
  `PLAYWRIGHT_GATEWAY_URL` + `PLAYWRIGHT_GATEWAY_TOKEN` are set. Tests
  the textarea renders, accepts input, and doesn't drop keystrokes
  under multi-line load (regression test for the per-keystroke
  re-render fix).

## Not yet covered

- **Agent-to-agent handoff** (`HandoffCard` / `SubagentInlineTranscript`).
  Needs a gateway with at least two agents wired up so a parent can
  spawn a subagent via `oc_sessions_spawn` and we can watch the inline
  transcript stream. The plumbing is there in `composer.spec.ts`'s
  beforeEach -- just add a test that submits a "/spawn ..." message and
  waits for the handoff card to mount + stream tokens.
