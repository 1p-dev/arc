/**
 * The values a harness agent's MCP servers are given at session start
 * (`harness-mcp-secrets.ts`): resolved as the harness agent itself, in its
 * session's project, and undefined, with a line naming no value, when it may
 * not have them.
 */

import { describe, expect, it } from "vitest";
import { harnessMcpSecretFiller } from "./harness-mcp-secrets.js";
import { VaultAccessDeniedError } from "./service.js";
import type { VaultAuthorizationContext } from "./types.js";

const SECRET = "lin_api_stand_in_0123456789"; // secret-scan-ok: a stand-in, never a real key

function serviceFor(holder: string) {
  const asked: VaultAuthorizationContext[] = [];
  return {
    asked,
    getService: async () =>
      ({
        resolveForHarnessMcp: async (context: VaultAuthorizationContext, itemId: string) => {
          asked.push(context);
          if (context.principalType !== "harness" || context.principalId !== holder || itemId !== "item-1") {
            throw new VaultAccessDeniedError("policy_denied");
          }
          return Buffer.from(SECRET, "utf8");
        },
      }) as never,
  };
}

describe("a harness agent's MCP values", () => {
  it("are resolved as the harness agent itself, by its session key, in its session's project", async () => {
    const { asked, getService } = serviceFor("robin");
    const fill = harnessMcpSecretFiller("agent:robin:acp:11111111-1111-4111-8111-111111111111", {
      getService,
      projectOf: () => "project-a",
    });
    expect(await fill("item-1")).toBe(SECRET);
    expect(asked[0]).toMatchObject({ principalType: "harness", principalId: "robin", projectId: "project-a" });
  });

  it("are another harness agent's never: a grant to one does not fill another's server", async () => {
    const { getService } = serviceFor("robin");
    const fill = harnessMcpSecretFiller("agent:claude:acp:11111111-1111-4111-8111-111111111111", {
      getService,
      projectOf: () => "project-a",
    });
    expect(await fill("item-1")).toBeUndefined();
  });

  it("are undefined for an item the agent may not have, and for a key that names no agent", async () => {
    const { getService } = serviceFor("robin");
    const deps = { getService, projectOf: () => "project-a" };
    expect(await harnessMcpSecretFiller("agent:robin:acp:x", deps)("item-2")).toBeUndefined();
    expect(await harnessMcpSecretFiller("not-a-session", deps)("item-1")).toBeUndefined();
  });
});
