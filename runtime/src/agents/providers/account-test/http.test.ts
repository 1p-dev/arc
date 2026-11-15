import { describe, expect, it } from "vitest";
import { accountTestFailureForStatus, providerErrorWords, readAccountTestResponse } from "./http.js";

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("an account test reads the failure kind from the status, never the words", () => {
  it.each([
    [401, "auth"],
    [403, "auth"],
    [402, "billing"],
    [429, "rate_limit"],
    [504, "timeout"],
    [404, "failed"],
    [500, "failed"],
  ] as const)("HTTP %i is %s", (status, kind) => {
    expect(accountTestFailureForStatus(status)).toBe(kind);
  });
});

describe("the provider's own words are found where providers put them", () => {
  it.each([
    [{ error: { message: "Incorrect API key provided" } }, "Incorrect API key provided"],
    [
      { error: { code: "SUBSCRIPTION_TOKEN_INVALID", detail: "The provided subscription token is invalid." } },
      "The provided subscription token is invalid.",
    ],
    [{ detail: { error: "Unauthorized: missing or invalid API key." } }, "Unauthorized: missing or invalid API key."],
    [{ detail: { status: "invalid_api_key", message: "Invalid API key" } }, "Invalid API key"],
    [{ message: "Unauthorized" }, "Unauthorized"],
    [{ error: "Invalid token" }, "Invalid token"],
  ])("%j", (body, words) => {
    expect(providerErrorWords(JSON.stringify(body))).toBe(words);
  });

  it("keeps a body that is not JSON as it is", () => {
    expect(providerErrorWords("  Bad Gateway  ")).toBe("Bad Gateway");
  });
});

describe("readAccountTestResponse", () => {
  it("passes a 2xx with what the body found", async () => {
    const outcome = await readAccountTestResponse(json({ data: [1, 2, 3] }, 200), {
      method: "Checked the key with /models",
      detail: (body) => `${(body as { data: unknown[] }).data.length} models`,
    });
    expect(outcome).toEqual({ ok: true, method: "Checked the key with /models", detail: "3 models" });
  });

  it("fails anything else with the status and the provider's words", async () => {
    const outcome = await readAccountTestResponse(json({ error: { message: "Invalid key" } }, 401), {
      method: "Checked the key with /models",
    });
    expect(outcome).toEqual({
      ok: false,
      method: "Checked the key with /models",
      reason: "auth",
      message: "HTTP 401: Invalid key",
    });
  });

  it("lets the provider's own code name the kind where its status does not", async () => {
    const outcome = await readAccountTestResponse(json({ error: { code: "TOKEN_BAD", detail: "Bad token." } }, 422), {
      method: "Ran a search",
      reasonFor: (_status, body) =>
        (body as { error: { code: string } }).error.code === "TOKEN_BAD" ? "auth" : undefined,
    });
    expect(outcome).toMatchObject({ ok: false, reason: "auth", message: "HTTP 422: Bad token." });
  });

  it("passes a refusal the provider's test accepts as proof of the key", async () => {
    const outcome = await readAccountTestResponse(json({ error: { message: "Access denied" } }, 403), {
      method: "Checked the key",
      accept: (status) => (status === 403 ? "Known key, no billing access" : undefined),
    });
    expect(outcome).toEqual({ ok: true, method: "Checked the key", detail: "Known key, no billing access" });
  });
});
