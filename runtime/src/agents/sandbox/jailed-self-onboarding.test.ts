/**
 * A jailed agent never onboards itself (operator ruling, 2026-10-20): it has
 * no `onboarding_complete`, so the bootstrap hook leaves the self-onboarding
 * playbooks (BOOTSTRAP.md, ONBOARDING.md) out of its prompt, whether they come
 * as a standard bootstrap file or as a custom one its prompt config names. A
 * playbook it could never finish would have it interview every visitor.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { PROMPT_CONFIG_FILENAME } from "../prompt-config/config.js";
import { installAgentBootstrapHook } from "../prompt/bootstrap-hook.js";

type BootstrapFile = { name: string; path: string; content?: string; missing: boolean };
type BootstrapHandler = (event: { context: Record<string, unknown> }) => Promise<void>;

let env: A2aTestEnvironment;
let handler: BootstrapHandler;

beforeEach(() => {
  env = createA2aTestEnvironment("jailed-self-onboarding-");
  env.writeAgentsConfig([
    { id: "shopbot", sandbox: { mode: "all" } },
    { id: "scout", sandbox: { mode: "off" } },
  ]);
  invalidateAgentLocalResourcePrincipalCache();
  const handlers: BootstrapHandler[] = [];
  installAgentBootstrapHook({
    registerHook: (_name: string, fn: BootstrapHandler) => handlers.push(fn),
  } as unknown as PlayerOnePluginApi);
  handler = handlers[0];
});

afterEach(() => {
  env.dispose();
  invalidateAgentLocalResourcePrincipalCache();
});

/** A workspace with both playbooks on disk, and a prompt config naming ONBOARDING.md as a custom file. */
function workspaceFor(agentId: string): { dir: string; files: BootstrapFile[] } {
  const dir = path.join(env.directory, `workspace-${agentId}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ["BOOTSTRAP.md", "ONBOARDING.md", "AGENTS.md"]) {
    fs.writeFileSync(path.join(dir, name), `# ${name}`);
  }
  fs.writeFileSync(
    path.join(dir, PROMPT_CONFIG_FILENAME),
    JSON.stringify({
      version: 2,
      bootstrap: { standard: { "AGENTS.md": true }, custom: [{ path: "ONBOARDING.md", enabled: true }] },
    }),
  );
  const files = ["AGENTS.md", "BOOTSTRAP.md"].map((name) => ({
    name,
    path: path.join(dir, name),
    content: `# ${name}`,
    missing: false,
  }));
  return { dir, files };
}

async function bootstrapNames(agentId: string): Promise<string[]> {
  const { dir, files } = workspaceFor(agentId);
  const context: Record<string, unknown> = { workspaceDir: dir, agentId, bootstrapFiles: files };
  await handler({ context });
  return (context.bootstrapFiles as BootstrapFile[]).map((file) => file.name);
}

describe("a jailed agent's bootstrap files", () => {
  it("leave out BOOTSTRAP.md and ONBOARDING.md, standard or custom", async () => {
    const names = await bootstrapNames("shopbot");
    expect(names).toContain("AGENTS.md");
    expect(names).not.toContain("BOOTSTRAP.md");
    expect(names).not.toContain("ONBOARDING.md");
  });

  it("are unchanged for an agent out of the jail (the control)", async () => {
    const names = await bootstrapNames("scout");
    expect(names).toContain("BOOTSTRAP.md");
    expect(names).toContain("ONBOARDING.md");
  });
});
