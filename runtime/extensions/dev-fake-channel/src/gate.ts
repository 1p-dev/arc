/**
 * The fake operator channel's gate, as the extension reads it.
 *
 * The owner is `src/dev-fake/gate.ts` (`isDevFakeChannelEnabled`); an
 * extension reaches core through the plugin SDK only and no seam re-exports it,
 * so this is a copy, and `gate.test.ts` fails when the two answer differently.
 * The loader already keeps the plugin out when the gate is shut; register()
 * asks again so that a copy of this code loaded under another id still
 * registers nothing.
 */

/** `DEV_FAKE_CHANNEL_ID` in `src/dev-fake/gate.ts`: the channel id and the plugin id. */
export const DEV_FAKE_CHANNEL_ID = "dev-fake-channel";

type Env = Record<string, string | undefined>;

/** `PLAYER_ONE_DEV_FAKE_PROVIDER=1`, and never inside a Kubernetes pod (every customer tenant is one). */
export function isDevFakeChannelEnabled(env: Env = process.env): boolean {
  const devFake = (env.PLAYER_ONE_DEV_FAKE_PROVIDER ?? "").trim() === "1";
  const kubernetes = (env.KUBERNETES_SERVICE_HOST ?? "").trim() !== "";
  return devFake && !kubernetes;
}
