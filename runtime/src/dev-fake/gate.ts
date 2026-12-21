/**
 * The dev-fake gate: the one place that decides whether this process is a
 * development machine that asked for the fake fixtures.
 *
 * `PLAYER_ONE_DEV_FAKE_PROVIDER=1` switches on the fake model provider and its
 * `dev-fake-*` agents (`dev-fake/index.ts`) and the isolated update preview
 * (`update.dev.preview`). It is set on the development boxes' runtime units and
 * on no tenant.
 *
 * The fake operator channel (`runtime/extensions/dev-fake-channel`) asks for
 * more, because it lets a gateway caller speak as the operator on a channel:
 * the same variable AND a process that is not a Kubernetes pod. The variable
 * alone is reachable from inside a tenant -- `1p.json` `env.vars` and the
 * state directory's `.env` are both copied into `process.env` at config load
 * (`config/config-env-vars.ts`, `infra/dotenv.ts`) -- while
 * `KUBERNETES_SERVICE_HOST`, which Kubernetes puts into every pod, can be
 * neither removed nor overridden by either of them: both only add names that
 * are not already set. Every customer tenant is a Kubernetes pod, so no setting
 * a tenant can write switches the channel on.
 *
 * A leaf (no imports), so the plugin loader's enable decision
 * (`plugins/config-state.ts`) can read it without dragging a subtree into the
 * graphs that reach the loader.
 */

/** The fake operator channel's id, which is also its plugin id. */
export const DEV_FAKE_CHANNEL_ID = "dev-fake-channel";

/** Why the loader keeps the fake channel's plugin out when the gate is shut. */
export const DEV_FAKE_CHANNEL_GATE_REASON = "dev fixture: needs PLAYER_ONE_DEV_FAKE_PROVIDER=1 outside Kubernetes";

type Env = Record<string, string | undefined>;

/** The dev-fake provider, its agents and the update preview. */
export function isDevFakeProviderEnabled(env: Env = process.env): boolean {
  return (env.PLAYER_ONE_DEV_FAKE_PROVIDER ?? "").trim() === "1";
}

/** True inside a Kubernetes pod, which is where every customer tenant runs. */
export function isKubernetesPod(env: Env = process.env): boolean {
  return (env.KUBERNETES_SERVICE_HOST ?? "").trim() !== "";
}

/** The fake operator channel: the dev-fake gate, and never inside Kubernetes. */
export function isDevFakeChannelEnabled(env: Env = process.env): boolean {
  return isDevFakeProviderEnabled(env) && !isKubernetesPod(env);
}

const LISTENING_PORT_KEY = Symbol.for("player-one.dev-fake.listeningPort");

/**
 * Record the port this process's own fake model server is listening on (`dev-fake/index.ts`, once `listen` succeeds).
 * Kept on `globalThis` so every module graph in the process reads the same value.
 */
export function recordDevFakeListeningPort(port: number | undefined): void {
  (globalThis as Record<symbol, unknown>)[LISTENING_PORT_KEY] = port;
}

/** The port this process's fake model server is listening on, or undefined when it is not listening. */
export function devFakeListeningPort(): number | undefined {
  const port = (globalThis as Record<symbol, unknown>)[LISTENING_PORT_KEY];
  return typeof port === "number" ? port : undefined;
}
