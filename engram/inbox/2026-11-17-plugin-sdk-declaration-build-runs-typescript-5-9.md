---
date: 2026-11-17
kind: problem
tags: [build, typescript, tsgo, plugin-sdk, declarations, build-plugin-sdk-dts, check-landing, dom-asynciterable, readablestream, protocol-proxy]
topic: The plugin SDK's declaration build runs TypeScript 5.9 and fails on code tsgo passes; check-landing now runs it
---

# The declaration build is a second compiler (2026-11-17)

The runtime build (`pnpm build`) stopped on main at `build:plugin-sdk:dts` with four TS2352 errors, "Conversion of type 'ReadableStream<Uint8Array<ArrayBuffer>>' to type 'AsyncIterable<Uint8Array<ArrayBufferLike>>' may be a mistake": `upstream.body as AsyncIterable<Uint8Array>` in `protocol-proxy-anthropic-strict.ts` (524), `protocol-proxy-responses-attempt.ts` (69, 104) and `protocol-proxy-responses-forward.ts` (234). A fleet runner's `build_dist` hit it first (runner-3, sha 56f061dc70). `pnpm tsgo` and the type-aware lint were green.

## Why tsgo passed

- `pnpm tsgo` is TypeScript 7.0.2 (`@typescript/native`); `build:plugin-sdk:dts` is `node ./node_modules/typescript/bin/tsc`, TypeScript 5.9.3, kept for declaration emission (engram 2026-07-26, the staged TypeScript 7 adoption).
- TypeScript 6 and later put `ReadableStream`'s `[Symbol.asyncIterator]` inside the DOM lib. TypeScript 5.9 keeps it in `DOM.AsyncIterable`, which `runtime/tsconfig.json` did not name. So the cast was fine to one compiler and "may be a mistake" to the other.
- The strict proxy's cast had been there since September. It failed only now because the plugin SDK's declaration program did not reach the proxy until the harness seat route (b45f9272f2): `plugin-sdk/acp-runtime.ts` -> `acp/control-plane/manager.ts` -> `manager.core.ts` -> `harness-endpoint.ts` -> `harness-endpoint.runtime.ts` -> `seat-keys/harness-session.ts` -> `gateway/seat-listener.ts` -> `protocol-proxy-http.ts` -> the proxies. Found with `tsc -p tsconfig.plugin-sdk.dts.json --explainFiles` and a walk back from the file. The program is now 7,773 files, 155 of them in `src/gateway`.
- Node's default heap is not enough for it: on runner-a it died at 2 GB ("Reached heap limit") before printing an error. The runners' dist build gives it `--max-old-space-size=6144`; peak container memory was about 3.2 GB.

## The fix

- `runtime/tsconfig.json` names `DOM.AsyncIterable` (TypeScript 7 accepts the name and has the types in DOM anyway), and the four casts go: `for await (const chunk of upstream.body)`.
- Not a `getReader()` loop: the stream's own iterator cancels the body on a `break` or an early `return`, which `readCapped` and `readResponsesLead` rely on; a reader loop that only releases its lock would leave the upstream body open. `instance-transfer/network.ts`'s `chunksOf` is such a reader loop, written for this same gap; its comment is now out of date, and it could become `readJsonBytes(response.body)`.

## What catches it now

`scripts/check-landing.sh` has a `plugin-sdk-dts` step: `pnpm -s build:plugin-sdk:dts` into the run's scratch folder, with a 6 GB heap, whenever runtime source outside the tests, a runtime tsconfig, `runtime/package.json` or the lockfile changed. About 90 s on runner-a. Its `--list` names it, and `platform-tests/unit/check-landing.test.ts` pins when it runs. Any TypeScript 7 versus 5.9 difference, and declaration-only errors (TS2742, TS4xxx) that a `--noEmit` check never reports, land there instead of in a roll.
