import { describe, expect, it } from "vitest";
import { readOAuthErrorCode } from "../../easyclaw/src/agents/auth-profiles/oauth-error-code.js";

describe("readOAuthErrorCode", () => {
  it.each([
    ["plain provider prose", new Response("invalid_grant: token expired", { status: 400 })],
    [
      "nested message prose",
      Response.json({ error: { message: "invalid_grant: token expired" } }, { status: 400 }),
    ],
    ["a scalar JSON body", Response.json("invalid_grant", { status: 400 })],
    ["an array JSON body", Response.json([{ error: "invalid_grant" }], { status: 400 })],
  ])("does not promote %s to a canonical OAuth code", async (_label, response) => {
    await expect(readOAuthErrorCode(response)).resolves.toBeUndefined();
  });

  it.each([
    [{ error: "invalid_grant" }, "invalid_grant"],
    [{ error: { code: "invalid_grant_error" } }, "invalid_grant"],
    [{ error: { type: "temporarily_unavailable" } }, "temporarily_unavailable"],
  ])("preserves an exact allowlisted structured code", async (body, expected) => {
    await expect(readOAuthErrorCode(Response.json(body, { status: 400 }))).resolves.toBe(expected);
  });
});
