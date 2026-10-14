/**
 * Every path the gateway serves on the public origin must reach it through each
 * front door this repository ships, and each front door must send the gateway
 * nothing it does not serve.
 *
 * A front door that serves the UI as its catch-all hands any path it does not
 * route to the UI, which answers with its index page. That is how host.example.com (bare
 * metal) lost `/__a2a__` and `/webhooks`, how Kubernetes tenants lost
 * `/__avatar-pool__`, and how Compose lost `/proxy` and `/hooks`: each copy of
 * the list was written by hand and nobody compared it with the runtime. Here the
 * list comes from the runtime itself -- the routes the gateway registers, read
 * back from the core route registry after the real registrars have run, plus the
 * protocol-proxy table and the few paths its own HTTP server answers -- and both
 * shipped copies are held to it:
 *   - bare metal: `scripts/deploy/remote/front-door.sh paths`, which renders the
 *     host's Traefik file on every gateway deploy;
 *   - Compose: the Traefik labels on the gateway service in
 *     `ops/deploy/docker-compose.yml`.
 * The Kubernetes ingress lives in player-one-admin and cannot be read from
 * here; its list is the same set.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLAYER_ONE_CONFIG_PATH_ENV, PLAYER_ONE_STATE_DIR_ENV } from "../../canon/env-names.js";
import { clearCoreHttpRoutesForTest, coreHttpRoutes, registerCoreHttpRoute } from "../../plugins/core-registrations.js";
import { PROTOCOL_PROXY_ENDPOINTS } from "../protocol-proxy-endpoints.js";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..", "..");

/**
 * Paths the gateway's own HTTP server answers before the route registry is
 * consulted, so no registrar names them: the readiness probe, the WebSocket
 * (served at the root; every front door strips `/ws`), the auth and
 * compatibility API, the OpenAI-compatible API, and the hooks under
 * `hooks.path` (default `/hooks`).
 */
const SERVED_BY_THE_HTTP_SERVER = ["/health", "/ws", "/api", "/v1", "/hooks"];

/**
 * Registered, but never public. The admin control plane reaches `/internal`
 * inside the cluster, not through the tenant's front door, and no front door
 * routes it.
 */
const NOT_PUBLIC = new Set(["/internal"]);

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p);
const covers = (prefix: string, path: string): boolean => path === prefix || path.startsWith(`${prefix}/`);

function bareMetalPrefixes(): string[] {
  const out = execFileSync("bash", [join(repoRoot, "scripts", "deploy", "remote", "front-door.sh"), "paths"], {
    encoding: "utf8",
  });
  return out.split("\n").filter(Boolean).map(trimSlash);
}

/** Every path a Traefik label on the Compose gateway service sends to it. */
function composePrefixes(): string[] {
  const compose = readFileSync(join(repoRoot, "ops", "deploy", "docker-compose.yml"), "utf8");
  const routers = [...compose.matchAll(/traefik\.http\.routers\.([\w-]+)\.service=gateway"/g)].map((m) => m[1]);
  const prefixes: string[] = [];
  for (const router of routers) {
    const rule = compose.match(new RegExp(`traefik\\.http\\.routers\\.${router}\\.rule=(.*)"`))?.[1] ?? "";
    for (const m of rule.matchAll(/`(\/[^`]*)`/g)) {
      prefixes.push(trimSlash(m[1]));
    }
  }
  return prefixes;
}

let root: string;
const savedEnv = new Map<string, string | undefined>();
const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  PLAYER_ONE_CONFIG_PATH_ENV.easy,
  PLAYER_ONE_CONFIG_PATH_ENV.legacy,
  PLAYER_ONE_STATE_DIR_ENV.easy,
  PLAYER_ONE_STATE_DIR_ENV.legacy,
] as const;
let served: string[];

beforeAll(async () => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  root = mkdtempSync(join(tmpdir(), "player-one-front-door-"));
  mkdirSync(join(root, "state"), { recursive: true });
  const configPath = join(root, "state", "1p.json");
  writeFileSync(configPath, JSON.stringify({ agents: { list: [] } }), "utf-8");
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env[PLAYER_ONE_CONFIG_PATH_ENV.easy] = configPath;
  process.env[PLAYER_ONE_CONFIG_PATH_ENV.legacy] = configPath;
  process.env[PLAYER_ONE_STATE_DIR_ENV.easy] = join(root, "state");
  // The registrar starts the hosted-app reconciler once per process; this
  // test wants the registrations, not the autostart.
  (globalThis as Record<string, unknown>).__hostAppReconcilerStarted = true;

  clearCoreHttpRoutesForTest();
  const { installPlayerOneHttpRoutes } = await import("./routes.js");
  installPlayerOneHttpRoutes();
  const { registerWebhookIngressRoute } = await import("../player-one-registrations/webhooks/webhookIngress.js");
  registerWebhookIngressRoute({ registerHttpRoute: registerCoreHttpRoute } as never);

  const registered = coreHttpRoutes().map((route) => trimSlash(route.path));
  const proxied = PROTOCOL_PROXY_ENDPOINTS.flatMap((endpoint) =>
    [
      endpoint.completionsPath,
      endpoint.responsesPath,
      endpoint.messagesPath,
      endpoint.countTokensPath,
      endpoint.modelsPath,
    ].filter((p): p is string => typeof p === "string"),
  );
  served = [...new Set([...registered, ...proxied, ...SERVED_BY_THE_HTTP_SERVER])].filter((p) => !NOT_PUBLIC.has(p));
}, 180_000);

afterAll(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  clearCoreHttpRoutesForTest();
  rmSync(root, { recursive: true, force: true });
});

describe("the gateway's public paths and the front doors the repo ships", () => {
  it("reads the gateway's own routes from the registry, the A2A, webhook and avatar-pool ones among them", () => {
    for (const path of ["/__a2a__", "/webhooks", "/__avatar-pool__", "/__avatars__", "/mcp", "/oauth/callback"]) {
      expect(served).toContain(path);
    }
  });

  for (const [door, prefixesOf] of [
    ["bare metal (front-door.sh)", bareMetalPrefixes],
    ["Compose (docker-compose.yml labels)", composePrefixes],
  ] as const) {
    it(`${door} routes every path the gateway serves`, () => {
      const prefixes = prefixesOf();
      const missing = served.filter((path) => !prefixes.some((prefix) => covers(prefix, path)));
      expect(missing, `${door} would hand these to the UI's index page`).toEqual([]);
    });

    it(`${door} routes nothing the gateway does not serve`, () => {
      const prefixes = prefixesOf();
      const dead = prefixes.filter((prefix) => !served.some((path) => covers(prefix, path) || covers(path, prefix)));
      expect(dead, `${door} sends these to the gateway, which serves none of them`).toEqual([]);
    });
  }
});
