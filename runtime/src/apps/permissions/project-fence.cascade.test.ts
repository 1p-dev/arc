import { describe, expect, it } from "vitest";
import { appCascadeFilter, type AppProjectLookup } from "./index.js";

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const PROJECT_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const filed: Record<string, string> = { "agent:main:subagent:in-a": PROJECT_A, "agent:main:subagent:in-b": PROJECT_B };
const lookup: AppProjectLookup = {
  projectOfSession: (key) => filed[key] ?? "default",
  canonicalSessionKey: (key) => key.trim().toLowerCase(),
  jobInProject: () => false,
};
const app = {
  source: "arc" as const,
  name: "arc-live",
  scopeProjectId: PROJECT_A,
  credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
};

describe("the reach of a cascade an app's call sets off (chat.abort's subagent stop)", () => {
  it("keeps the app's project's children and drops another project's, however it is spelt", () => {
    const mayReach = appCascadeFilter({ internal: { app } }, lookup);
    expect(mayReach?.("agent:main:subagent:in-a")).toBe(true);
    expect(mayReach?.("agent:main:subagent:in-b")).toBe(false);
    expect(mayReach?.(" AGENT:MAIN:SUBAGENT:IN-B ")).toBe(false);
  });

  it("follows the project the connection holds now, after a switch", () => {
    const mayReach = appCascadeFilter({ internal: { app: { ...app, currentProjectId: PROJECT_B } } }, lookup);
    expect(mayReach?.("agent:main:subagent:in-b")).toBe(true);
    expect(mayReach?.("agent:main:subagent:in-a")).toBe(false);
  });

  it("keeps a child out when the lookup fails, and leaves any other caller's cascade alone", () => {
    const broken: AppProjectLookup = {
      ...lookup,
      projectOfSession: () => {
        throw new Error("store down");
      },
    };
    expect(appCascadeFilter({ internal: { app } }, broken)?.("agent:main:subagent:in-a")).toBe(false);
    expect(appCascadeFilter({ internal: {} }, lookup)).toBeUndefined();
    expect(appCascadeFilter(undefined, lookup)).toBeUndefined();
  });

  it("does not restrict an active site-wide mark, and fails closed when isSiteWideActive is omitted, false, or throws", () => {
    const siteApp = { ...app, siteWide: true as const, siteWidePageId: "dashboard", siteWideItemId: "live" };
    const activeLookup: AppProjectLookup = { ...lookup, isSiteWideActive: (mark) => mark.siteWide === true };
    expect(appCascadeFilter({ internal: { app: siteApp } }, activeLookup)).toBeUndefined();
    expect(appCascadeFilter({ internal: { app: siteApp } }, lookup)?.("agent:main:subagent:in-b")).toBe(false);
    expect(
      appCascadeFilter(
        { internal: { app: siteApp } },
        { ...lookup, isSiteWideActive: () => false },
      )?.("agent:main:subagent:in-b"),
    ).toBe(false);
    expect(
      appCascadeFilter(
        { internal: { app: siteApp } },
        {
          ...lookup,
          isSiteWideActive: () => {
            throw new Error("store down");
          },
        },
      )?.("agent:main:subagent:in-a"),
    ).toBe(false);
  });
});
