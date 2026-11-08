import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

// The `hosting` tool has no domain action: its only binding is the stable URL
// host-app mints for itself. A custom domain is the operator's, made outside
// the instance, and gateway-hosting hands it back (Frank, 2026-11-08). The map
// must not promise agents a self-service domain lane the tool cannot deliver.
describe("hosting-router hands custom domains back to the operator", () => {
  it("the hosting tool offers no domain action", () => {
    const tool = read("runtime/src/agents/tools/host-site.ts");
    const actions = tool.match(/enum: \[("mount", "host-app"[^\]]*)\]/)?.[1] ?? "";
    expect(actions).toContain('"unmount"');
    expect(actions).not.toMatch(/domain|bind/i);
  });

  it("the router sends site management to gateway-hosting and names the hand-off", () => {
    const router = read("runtime/assets/skills/hosting-router/SKILL.md");
    const gateway = read("runtime/assets/skills/gateway-hosting/SKILL.md");
    expect(router).not.toContain("port↔domain bindings (self-service)");
    expect(router).toContain(
      "| Manage a hosted site: list, logs, stop, restart, unmount. A custom domain is not self-service",
    );
    expect(router).toMatch(/^description: ".*a custom domain \(handed back to the operator\).*"$/m);
    expect(gateway).toContain("Custom domains and low-level binding changes are the operator's");
  });
});
