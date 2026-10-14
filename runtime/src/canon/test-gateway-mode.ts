/**
 * Canon fact: whether this process is a test run, and whether the gateway boot
 * it is about to do is the MINIMAL one.
 *
 * The minimal boot exists so a suite that wants a gateway to talk to does not
 * pay for the forty side systems a production boot starts -- safe-mode check,
 * deferred channel plugins, the resource monitor and governor, disk safeguards,
 * notices, heartbeats, usage and transcript listeners, Sentry, the update check,
 * the config reloader, the engram coordinator, lifecycle hooks. A suite opts in
 * by setting `PLAYER_ONE_TEST_MINIMAL_GATEWAY`; `gateway/server.impl.ts` decides.
 *
 * It decided wrongly for months. Both sites spelled the test-runner marker
 * `process.env.VITEST === "1"`, and vitest sets `VITEST="true"` (so does
 * `test/setup.ts`, explicitly). The only caller that ever got a minimal boot was
 * the one that spawned its own child process and wrote the marker by hand,
 * `test/helpers/gateway-e2e-harness.ts` (since deleted), which used `"1"`. Every in-process
 * suite -- 47 files through `installGatewayTestHooks` -- booted the full gateway
 * while asking for the minimal one, and the second site's
 * `process.env.VITEST !== "1"` guard started the model-pricing refresh (a real
 * fetch and a repeating timer) in every one of them, which is the exact opposite
 * of what it was written to do. Attributed by the tag-gate trio (2026-09-02) and
 * again by battery-187 (2026-09-03); fixed here.
 *
 * So the marker is read by PRESENCE and never by value. That is not a widening
 * to be generous: it is how the rest of the tree already spells it (`if
 * (process.env.VITEST)` at a dozen sites, and `env-names.ts`'s own boot guard
 * says why in as many words), and a reader that disagreed with those would be
 * the same defect wearing a different number. Both spellings a caller might
 * write, `"true"` and `"1"`, mean the same thing here.
 *
 * Nothing outside a test run can turn the minimal boot on: the opt-in alone is
 * not enough, so a stray `PLAYER_ONE_TEST_MINIMAL_GATEWAY` in a tenant's environment
 * cannot quietly deliver a gateway with its safety systems missing.
 */

import { readPlayerOneEnv, requirePlayerOneEnvAlias } from "./env-names.js";

/** The opt-in's canonical name. Paired with `PLAYER_ONE_TEST_MINIMAL_GATEWAY` in `env-names.ts`. */
export const MINIMAL_TEST_GATEWAY_ENV = "PLAYER_ONE_TEST_MINIMAL_GATEWAY";

const MINIMAL_TEST_GATEWAY_ALIAS = requirePlayerOneEnvAlias(MINIMAL_TEST_GATEWAY_ENV);

/** The spellings that mean "off" for a flag whose presence would otherwise mean "on". */
const DISABLED_VALUES = new Set(["0", "false", "off", "no"]);

/**
 * Is this process a vitest run? Presence of the marker, not its value: vitest
 * writes `"true"` and hand-written callers write `"1"`.
 *
 * Deliberately NOT clever about `VITEST=0`: no launcher in this tree writes
 * that, every other reader here treats any value as yes, and a predicate that
 * disagreed with them would put the tree back where it started.
 */
export function isVitestRun(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.VITEST;
  return typeof raw === "string" && raw.trim() !== "";
}

/**
 * Has a caller explicitly turned the minimal boot OFF? This is what
 * `pnpm -C runtime test:gateway:full-boot` sets, so the whole gateway lane boots
 * the real thing on demand and in CI's `runtime-gateway-full-boot` lane. It has
 * to be distinguishable from "unset", because the suites opt themselves in.
 */
export function isMinimalTestGatewayDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = readPlayerOneEnv(env, MINIMAL_TEST_GATEWAY_ALIAS);
  return raw !== undefined && DISABLED_VALUES.has(raw.toLowerCase());
}

/** Has a caller asked for the minimal boot? The opt-in on its own, without the marker. */
export function isMinimalTestGatewayRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = readPlayerOneEnv(env, MINIMAL_TEST_GATEWAY_ALIAS);
  return raw !== undefined && !DISABLED_VALUES.has(raw.toLowerCase());
}

/** The gate `gateway/server.impl.ts` reads: a test run AND an opt-in, both. */
export function isMinimalTestGateway(env: NodeJS.ProcessEnv = process.env): boolean {
  return isVitestRun(env) && isMinimalTestGatewayRequested(env);
}

/**
 * Opt in, without overruling an explicit opt-out.
 *
 * `installGatewayTestHooks` calls this before every gateway test, so a plain
 * assignment would make the full-boot lane impossible: the harness would put the
 * flag back on between the launcher setting it to `0` and the boot reading it.
 */
export function requestMinimalTestGateway(env: NodeJS.ProcessEnv = process.env): void {
  if (isMinimalTestGatewayDisabled(env)) {
    return;
  }
  env[MINIMAL_TEST_GATEWAY_ENV] = "1";
}
