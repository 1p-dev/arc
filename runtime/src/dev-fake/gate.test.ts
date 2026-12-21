import { describe, expect, it } from "vitest";
import {
  DEV_FAKE_CHANNEL_ID as EXTENSION_CHANNEL_ID,
  isDevFakeChannelEnabled as extensionChannelGate,
} from "../../extensions/dev-fake-channel/src/gate.js";
import { DEV_FAKE_CHANNEL_ID, isDevFakeChannelEnabled, isDevFakeProviderEnabled, isKubernetesPod } from "./gate.js";

/**
 * The dev-fake gate. The provider opens on `PLAYER_ONE_DEV_FAKE_PROVIDER=1`; the
 * fake operator channel also refuses any Kubernetes pod, because every customer
 * tenant is one. `1p.json` `env.vars` and the state directory's `.env` no longer
 * set the variable (config/config-env-vars.ts, infra/dotenv.ts); the pod check
 * stays as defense-in-depth.
 */

type Case = { env: Record<string, string | undefined>; provider: boolean; channel: boolean; what: string };

const K8S = "10.96.0.1";

const CASES: Case[] = [
  { what: "nothing set (a tenant, a fresh install)", env: {}, provider: false, channel: false },
  { what: "a development box", env: { PLAYER_ONE_DEV_FAKE_PROVIDER: "1" }, provider: true, channel: true },
  { what: "padded", env: { PLAYER_ONE_DEV_FAKE_PROVIDER: " 1 " }, provider: true, channel: true },
  { what: "any other truthy spelling", env: { PLAYER_ONE_DEV_FAKE_PROVIDER: "true" }, provider: false, channel: false },
  { what: "switched off", env: { PLAYER_ONE_DEV_FAKE_PROVIDER: "0" }, provider: false, channel: false },
  {
    what: "a Kubernetes pod with the variable set",
    env: { PLAYER_ONE_DEV_FAKE_PROVIDER: "1", KUBERNETES_SERVICE_HOST: K8S },
    provider: true,
    channel: false,
  },
  { what: "a Kubernetes pod", env: { KUBERNETES_SERVICE_HOST: K8S }, provider: false, channel: false },
  {
    what: "an empty Kubernetes variable",
    env: { PLAYER_ONE_DEV_FAKE_PROVIDER: "1", KUBERNETES_SERVICE_HOST: "  " },
    provider: true,
    channel: true,
  },
];

describe("the dev-fake gate", () => {
  for (const testCase of CASES) {
    it(`${testCase.what}: provider ${testCase.provider ? "on" : "off"}, channel ${testCase.channel ? "on" : "off"}`, () => {
      expect(isDevFakeProviderEnabled(testCase.env)).toBe(testCase.provider);
      expect(isDevFakeChannelEnabled(testCase.env)).toBe(testCase.channel);
    });
  }

  it("names a Kubernetes pod by the variable Kubernetes injects", () => {
    expect(isKubernetesPod({ KUBERNETES_SERVICE_HOST: K8S })).toBe(true);
    expect(isKubernetesPod({})).toBe(false);
  });
});

describe("the extension's copy of the channel gate", () => {
  // `extensions/dev-fake-channel` cannot import src/, so it spells the gate
  // out; it must answer exactly as the owner does, or the loader and the
  // extension's own register() would disagree about where the channel runs.
  it("answers every case the way the owner does", () => {
    for (const testCase of CASES) {
      expect(extensionChannelGate(testCase.env), testCase.what).toBe(isDevFakeChannelEnabled(testCase.env));
    }
  });

  it("uses the owner's channel id", () => {
    expect(EXTENSION_CHANNEL_ID).toBe(DEV_FAKE_CHANNEL_ID);
  });
});
