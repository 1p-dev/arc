import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");

describe("nano common router", () => {
  it("separates connecting credentials from using existing Vault items", () => {
    const nano = readFileSync(join(root, "easyclaw/assets/skill-data/nano-common-router/SKILL.md"), "utf8");
    const vault = readFileSync(join(root, "easyclaw/assets/skills/vault-router/SKILL.md"), "utf8");

    expect(nano).toContain(
      "Connect / hook up / authenticate an account, or store an API key / secret → `connect-credentials-router`.",
    );
    expect(nano).toContain(
      "Find or use an existing Vault item, saved credential, API key, secret, password, secure note, or `vault:{...}` reference; request Vault access or change a Vault grant → `vault-router`.",
    );
    expect(nano).not.toContain("`vault-use`");
    expect(vault).toContain(
      "Create, search, list, use or import an item; understand references; request or manage durable assignment | `vault-use`",
    );
  });
});
