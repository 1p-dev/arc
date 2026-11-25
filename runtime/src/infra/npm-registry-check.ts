/**
 * Arc never updates through npm: releases ship as runtime image tags. So
 * nothing here asks registry.npmjs.org for player-one's latest version, which
 * would only tell npm each install's version and address for an answer nobody
 * uses (A-1125-41, Frank 25 Nov 2026: no phoning home). The startup check
 * (`update-startup.ts`) and `player-one status` (`update-check.ts`) both
 * read this; its own module, so a test that mocks either still reads the real
 * one. Flipping it turns a registry request back on from every install: treat
 * it as a telemetry switch, not a feature flag.
 */
export const NPM_REGISTRY_CHECK_DISABLED: boolean = true;
