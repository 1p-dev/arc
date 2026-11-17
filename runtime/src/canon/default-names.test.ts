/**
 * The default names (operator ruling, 2026-10-16): the operator is Player One
 * and the main agent is Ready until either is named. The product is Arc since
 * 17 Nov 2026, and that rename leaves the operator's default alone until Frank
 * rules on it. The module owns both names; the
 * copies that cannot import it are pinned here: the seed config a fresh
 * install starts from, the built-in profile its main agent is seeded with, and
 * the first-run playbook the agent follows.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROFILES } from "../agents/registry/builtin-profiles.js";
import { DEFAULT_MAIN_AGENT_NAME, DEFAULT_OPERATOR_NAME, defaultAgentName } from "./default-names.js";
import { PRODUCT_NAME } from "./product-name.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const read = (relative: string) => readFileSync(`${repoRoot}${relative}`, "utf-8");

describe("the default names", () => {
  it("calls the operator Player One whatever the product is called, and the main agent Ready", () => {
    expect(PRODUCT_NAME).toBe("Arc");
    expect(DEFAULT_OPERATOR_NAME).toBe("Player One");
    expect(DEFAULT_OPERATOR_NAME).not.toBe(PRODUCT_NAME);
    expect(DEFAULT_MAIN_AGENT_NAME).toBe("Ready");
  });

  it("gives the default only to the main agent", () => {
    expect(defaultAgentName("main")).toBe("Ready");
    expect(defaultAgentName(" Main ")).toBe("Ready");
    expect(defaultAgentName("nova")).toBeUndefined();
    expect(defaultAgentName("coordinator")).toBeUndefined();
    expect(defaultAgentName(undefined)).toBeUndefined();
  });
});

describe("the copies a fresh install starts from", () => {
  it("seeds the main agent with no name in the seed config: its card has it, Ready until it is named", () => {
    const seed = JSON.parse(read("ops/deploy/1p.json")) as {
      agents: { list: Array<{ id: string; name?: string; identity?: { name?: string } }> };
    };
    const main = seed.agents.list.find((entry) => entry.id === "main");
    expect(main).toBeDefined();
    expect(main?.name).toBeUndefined();
    expect(main?.identity?.name).toBeUndefined();
    expect(defaultAgentName(main?.id)).toBe(DEFAULT_MAIN_AGENT_NAME);
  });

  it("seeds the main agent's profile as Ready", () => {
    expect(BUILTIN_PROFILES.find((profile) => profile.agentId === "main")?.name).toBe(DEFAULT_MAIN_AGENT_NAME);
  });

  it("has the first-run playbook use both defaults, and never call the agent Player One", () => {
    const bootstrap = read("ops/deploy/templates/BOOTSTRAP.md");
    expect(bootstrap).toContain(`the app shows you as "${DEFAULT_MAIN_AGENT_NAME}" until they give you one`);
    expect(bootstrap).toContain(`they show as "${DEFAULT_OPERATOR_NAME}", the name every new operator starts with`);
    expect(bootstrap).toContain(`you stay ${DEFAULT_MAIN_AGENT_NAME} and they stay ${DEFAULT_OPERATOR_NAME}`);
    expect(bootstrap).not.toContain("Your name is Player One");
    expect(bootstrap).not.toContain("I'm Player One");
    expect(bootstrap).not.toContain('default "Player One"');
  });
});
