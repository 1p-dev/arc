import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `/mcp` must reach the runtime wherever Player One is served
 * (private-repo/1p/plans/easy-mcp/PLAN.md, "Routes"). Without a route in front of it the
 * UI catch-all answers a harness's POST, the harness never connects, and
 * nothing logs: the same class of break /__a2a__ and /webhooks had in Compose.
 */

const repoRoot = path.resolve(import.meta.dirname, "../..");
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), "utf8");

describe("the /mcp route", () => {
  it("is routed to the gateway by exact path in the Compose deploy", () => {
    const compose = read("ops/deploy/docker-compose.yml");
    expect(compose).toContain('"traefik.http.routers.mcp.rule=Path(`/mcp`)"');
    expect(compose).toContain('"traefik.http.routers.mcp.service=gateway"');
    expect(compose).toContain('"traefik.http.routers.mcp.entrypoints=web"');
  });

  it("is proxied to the gateway by the Vite dev server", () => {
    const vite = read("ui/vite.config.ts");
    expect(vite).toMatch(/"\/mcp": \{\s*target: gatewayHttpTarget,/);
  });

  it("is the path the runtime registers", () => {
    const route = read("runtime/src/mcp-server/http-route.ts");
    expect(route).toContain('export const MCP_HTTP_PATH = "/mcp";');
  });
});
