import { afterEach, describe, expect, it, vi } from "vitest";
import { foldCloudMembers, readFoldMembers } from "./members.js";

/**
 * Fold's member operations on its control part, as Fold's agents call them:
 * a person by their 1p id or the email the organisation lists, a team or the
 * whole organisation through the space's sharing, and Fold's refusals in
 * words a person can act on. The token is read for each call and never kept.
 */

const ACCOUNT = {
  url: "https://query.fold.example",
  controlUrl: "https://control.fold.example/",
  key: async <T>(use: (credential: string) => Promise<T>) => use("test-token"),
};

type Call = { url: string; method: string; body?: unknown; auth?: string };

function stubFold(answer: { status: number; body: unknown }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({
        url,
        method: init.method ?? "GET",
        ...(typeof init.body === "string" ? { body: JSON.parse(init.body) } : {}),
        auth: (init.headers as Record<string, string>).authorization,
      });
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Fold's members of a space", () => {
  it("reads people, Owners and teams, each with its level", () => {
    expect(
      readFoldMembers({
        people: [{ id: "u-kit", level: "contribute", levelLabel: "Contributor", name: "Kit", inOrganisation: true }],
        owners: [{ id: "u-rose" }],
        teams: [{ id: "bakers", level: "read" }],
        memes: [{ id: "garden-helper", level: "read" }],
      }),
    ).toEqual([
      { kind: "person", id: "u-kit", name: "Kit", level: "contribute", inOrganisation: true },
      { kind: "owner", id: "u-rose", level: "admin" },
      { kind: "team", id: "bakers", level: "read" },
    ]);
  });

  it("gives a person a level by email on the control part, with the account's token", async () => {
    const calls = stubFold({ status: 200, body: { person: "u-kit", level: "contribute" } });
    await foldCloudMembers.set(ACCOUNT, "docs-a1b2", { email: "kit@example.org" }, "contribute");
    expect(calls).toEqual([
      {
        url: "https://control.fold.example/v1/spaces/docs-a1b2/members",
        method: "POST",
        body: { email: "kit@example.org", level: "Contributor" },
        auth: "Bearer test-token",
      },
    ]);
  });

  it("moves a person by id, a team through sharing, and removes a person", async () => {
    const calls = stubFold({ status: 200, body: {} });
    await foldCloudMembers.set(ACCOUNT, "docs-a1b2", { person: "u-kit" }, "read");
    await foldCloudMembers.set(ACCOUNT, "docs-a1b2", { team: "bakers" }, "edit");
    await foldCloudMembers.remove(ACCOUNT, "docs-a1b2", { person: "u-kit" });
    await foldCloudMembers.remove(ACCOUNT, "docs-a1b2", { organisation: true });
    expect(calls.map((call) => [call.method, call.url.replace("https://control.fold.example", ""), call.body])).toEqual(
      [
        ["PUT", "/v1/spaces/docs-a1b2/members/u-kit", { level: "Viewer" }],
        ["PUT", "/v1/spaces/docs-a1b2/sharing/teams/bakers", { level: "Editor" }],
        ["DELETE", "/v1/spaces/docs-a1b2/members/u-kit", undefined],
        ["PUT", "/v1/spaces/docs-a1b2/sharing/organisation", { level: null }],
      ],
    );
  });

  it("encodes a hostile id as one path segment", async () => {
    const calls = stubFold({ status: 200, body: {} });
    await foldCloudMembers.set(ACCOUNT, "docs-a1b2", { person: "../../v1/spaces/other" }, "read");
    expect(calls[0]?.url).toBe(
      "https://control.fold.example/v1/spaces/docs-a1b2/members/..%2F..%2Fv1%2Fspaces%2Fother",
    );
  });

  it.each([
    ["not-a-member", 403, "member_not_in_organisation", /Invite them to the organisation in 1p's console/],
    ["not-permitted", 403, "member_needs_admin", /needs Admin/],
    ["not-available-yet", 501, "member_kind_not_available", /one by one/],
  ])("says what Fold's %s means", async (code, status, expected, words) => {
    stubFold({ status, body: { error: code, detail: "" } });
    await expect(
      foldCloudMembers.set(ACCOUNT, "docs-a1b2", { email: "kit@example.org" }, "read"),
    ).rejects.toMatchObject({
      code: expected,
      message: expect.stringMatching(words),
    });
  });

  it("asks for the account's control address when it has none", async () => {
    await expect(foldCloudMembers.list({ url: ACCOUNT.url, key: ACCOUNT.key }, "docs-a1b2")).rejects.toMatchObject({
      code: "fold_control_address_missing",
    });
  });
});
