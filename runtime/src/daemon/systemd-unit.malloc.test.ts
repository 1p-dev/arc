import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GATEWAY_SYSTEMD_MALLOC_ENV, buildSystemdUnit } from "./systemd-unit.js";

/**
 * A bare-metal gateway unit carries the glibc allocator settings the container
 * image sets, so freed native memory goes back to the system on hosts too.
 */

const buildOnHostPath = fileURLToPath(new URL("../../../scripts/deploy/remote/build-on-host.sh", import.meta.url));

function renderUnit(environment: Record<string, string | undefined>): string {
  return buildSystemdUnit({
    description: "Player One Gateway",
    programArguments: ["/usr/bin/node", "/opt/player-one/dist/index.js", "gateway", "--port", "18789"],
    environment,
  });
}

describe("the gateway unit's allocator settings", () => {
  it("matches the container image's values", () => {
    const dockerfile = fs.readFileSync(fileURLToPath(new URL("../../../Dockerfile", import.meta.url)), "utf8");
    for (const [name, value] of Object.entries(GATEWAY_SYSTEMD_MALLOC_ENV)) {
      expect(dockerfile).toMatch(new RegExp(`^ENV ${name}=${value}$`, "m"));
    }
  });

  it("writes each setting into [Service] exactly once", () => {
    const unit = renderUnit({ HOME: "/home/operator" });
    for (const [name, value] of Object.entries(GATEWAY_SYSTEMD_MALLOC_ENV)) {
      expect(unit).toContain(`Environment=${name}=${value}`);
      expect(unit.match(new RegExp(`^Environment=${name}=`, "gm"))).toHaveLength(1);
    }
    expect(unit).toContain("Environment=HOME=/home/operator");
  });

  it("keeps an operator's own value instead of the default", () => {
    const unit = renderUnit({ MALLOC_ARENA_MAX: "4" });
    expect(unit).toContain("Environment=MALLOC_ARENA_MAX=4");
    expect(unit).not.toContain("Environment=MALLOC_ARENA_MAX=2");
    expect(unit.match(/^Environment=MALLOC_ARENA_MAX=/gm)).toHaveLength(1);
  });

  it("gives an installed unit the same values through the deploy's drop-in", () => {
    const script = fs.readFileSync(buildOnHostPath, "utf8");
    const expected = Object.entries(GATEWAY_SYSTEMD_MALLOC_ENV)
      .map(([name, value]) => `${name}=${value}`)
      .join(" ");
    expect(script).toMatch(new RegExp(`^GATEWAY_MALLOC_ENV="${expected}"$`, "m"));
    // Applied in the cutover, right after the memory limit, while the gateway is stopped.
    expect(script).toMatch(/^\s+ensure_gateway_memory_limit\n\s+ensure_gateway_malloc_env$/m);
  });
});
