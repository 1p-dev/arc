> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Managed browser lifecycle findings from #847

2026-09-25, branch `lane/ui-managed-browser-847`. Support case: a managed Chromium profile reported `running:true cdpReady:true` with a real pid, a page loaded, the browser was gone about 40 seconds later, and the next calls failed with `Failed to start Chrome CDP on port <port> for profile <name>`. A bounded review of the tenant's gateway log found no browser failure lines. The exact trigger on the tenant was not proved (no tenant access); the defects below were each proved in code and fixed with a test.

## The "expected" flag race hid every unasked death

`attachManagedBrowserProcessDiagnostics` in `runtime/src/browser/chrome.ts` wrote the `evt=browser.exit` line after a 250 ms stderr grace, and read "expected" (was this a stop we asked for?) only then. The owner's exit handler (`attachRunning` in `server-context.availability.ts`) cleans up a dead browser with `stopPlayerOneChrome()`, which marks the process stop-requested, and it runs inside that grace. So every managed browser that crashed or was killed was logged at info as `expected=true`, with the stderr tail dropped. That is why the tenant log had nothing to find. The flag is now read at the moment of exit.

When reading older logs (before this fix): `evt=browser.exit ... expected=true` does not mean we stopped it. Look for a preceding `evt=browser.idle-stop`, a `/stop` call, or a watchdog line; without one, it was a death. dev-host's journal has several `expected=true signal=SIGABRT` exits of this kind (2026-09-03, 09-20, 09-21).

## How to read the new launch-failure evidence

`Failed to start Chrome CDP on port N for profile "X".` is now followed by one of:

- `Chromium (pid P) exited during startup (code C, signal S).` The browser died before its DevTools port answered. Read the stderr tail that follows.
- `... Another live process (pid Q) holds this profile's ProcessSingleton lock, so the new browser could not take the profile.` The new Chromium handed the profile to (or waited on) pid Q and never served the port. Chromium waits about 20 s on an unresponsive lock holder, longer than our 15 s launch window. Find out what pid Q is; if it is a Chromium of ours, the relaunch path now stops it first (see below).
- `Chromium (pid P) was still running after Nms, but its DevTools endpoint never answered.` The browser was up but silent: CPU starvation, or the port could not be bound.

The same text is logged as `evt=browser.launch-failed profile=... port=...`, so it survives a caller that swallows the error.

## Lifecycle fixes on the same branch

- One `ensureBrowserAvailable` at a time per profile and endpoint across the process (`KeyedAsyncQueue`). Profile contexts are rebuilt per request, so two agent runs could each launch a Chromium into one profile, and the loser's handle replaced the winner's in runtime state.
- `stopPlayerOneChrome(handle)` passes the handle's pid to `closeOwnedChromeByCdp`, which refuses a profile owner under any other pid. Before, stopping an out-of-date handle sent `Browser.close` to whichever browser held the profile.
- When the port does not answer HTTP at all, the launch path reads the durable owner (`readDurablePlayerOneChromeOwner`: lock plus command line naming this profile and port), gives it a bounded 3 s second look, and stops it before launching, as the WebSocket-silent branch has done since #737. Logged as `evt=browser.unhealthy-owned ... reason=cdp-http-unreachable`; a stop that fails is refused as `state=managed-unhealthy` with "CDP endpoint" in the message.
- `startBrowserControlServiceFromConfig` shares one in-flight start, so two first callers no longer build two runtime states (two startup reapers, and the later state dropping the earlier one's browser handles).

## Zombies: what is and is not true on tenants

`kill(pid, 0)` and `kill(-pgid, 0)` both succeed for zombies. `isChromiumProcessAlive` and `hasRunningChromeExited` now read `/proc/<pid>/stat` and count state Z or X as exited, so a group of unreaped Chromium children can no longer keep a stop looping until `Failed to stop Chromium process tree rooted at pid`.

Whether zombies actually pile up depends on PID 1. Verified with `unshare -Urpf --mount-proc` on the dev box: with Node as PID 1 (the `runtime/Dockerfile` shape, `CMD ["node", "1p.mjs", "gateway"]`), an orphaned child stays `Z` indefinitely; with dash as PID 1 it is reaped at once. The tenant release image is the root `Dockerfile`, whose `CMD ["sh", "/app/deploy/start.sh"]` keeps dash as PID 1. start.sh runs the gateway in the background and waits in a `sleep 1` loop, and dash's wait reaps any child, so tenants reap orphans already and need no tini. `runtime/Dockerfile` is not built by any workflow (the gateway build uses the root `Dockerfile`, the boot matrix `scripts/boot-matrix/Dockerfile`). If it is ever shipped, it needs an init.

## Still open

- The two browser control states in one gateway process: `server.ts` (HTTP control server, started at boot) and `control-service.ts` (the in-process dispatcher the tool uses). A `browser.*` config hot reload runs `stopBrowserControlServer`, which stops every configured managed browser by CDP ownership proof, including the ones the dispatcher's state launched.
- Supported per-profile Chromium launch arguments and a shared-memory setting for managed browsers (the issue's second request) were not addressed.

## Current retrieval

- an internal note
