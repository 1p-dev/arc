import { afterEach, describe, expect, it, vi } from "vitest";
import { INSTANCE_WIDE_FAMILIES, INSTANCE_WIDE_METHODS } from "../../gateway/method-project-scope-declarations.js";
import { projectScopeOf } from "../../gateway/method-project-scope.js";
import { listGatewayMethods } from "../../gateway/server-methods-list.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import {
  APP_ANSWER_FAILED_METHOD,
  APP_METHOD_REFUSED_CODE,
  APP_PAGE_WRITE_METHODS,
  APP_SESSION_METHODS,
  APP_SITE_WIDE_CONFIRM_METHOD,
  appHearsEvent,
  appHearsPayload,
  appMethodRefusal,
  appProjectScope,
  type AppProjectLookup,
  type AppProjectScope,
} from "./index.js";
import * as installation from "./installation.js";

/**
 * No new widening path: allowing `touches.widened` for site-wide marks must NEVER open any method that was never
 * project-scoped (vault/secrets, config, operator permissions/approvals/pairing, every registered non-project method,
 * every instance-wide family, and undeclared plugin methods). Page writes (`apps.pages.create`, `.update`, `.delete`,
 * `.reset`) are refused to every app connection so an app can never make itself whole-site.
 */

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const PROJECT_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const A_KEY = "agent:main:dashboard:aaaa";
const B_KEY = "agent:main:dashboard:bbbb";

const lookup: AppProjectLookup = {
  projectOfSession: (key) => (key === A_KEY ? PROJECT_A : key === B_KEY ? PROJECT_B : DEFAULT_PROJECT_ID),
  canonicalSessionKey: (key) => key.trim().toLowerCase(),
  jobInProject: () => false,
  entityProjects: () => [],
  isProject: (id) => id === PROJECT_A || id === PROJECT_B || id === DEFAULT_PROJECT_ID,
  isSiteWideActive: (app) => app.siteWide === true,
};

const live = { isLive: () => true };

const baseMark: AppConnectionMark = {
  source: "arc",
  name: "arc-live",
  scopeProjectId: PROJECT_A,
  credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
};
const siteWideMark: AppConnectionMark = {
  ...baseMark,
  siteWide: true,
  siteWidePageId: "dashboard",
  siteWideItemId: "live",
};

/** Representative methods for every instance-wide family plus high-sensitivity vault/config/permission methods. */
const FAMILY_SAMPLES: readonly string[] = [
  ...INSTANCE_WIDE_FAMILIES.map((prefix) => `${prefix}probe`),
  "secrets.list",
  "secrets.get",
  "connections.vaultClients",
  "connections.bindCustomOAuthClient",
  "config.get",
  "config.patch",
  "config.apply",
  "permission.list",
  "permission.resolve",
  "exec.approval.resolve",
  "device.pair.approve",
  "device.token.revoke",
  "operator.setConfig",
  "operator.respondToRequest",
  "apikeys.create",
  "pools.update",
  "someplugin.unclassified",
];

/** Every registered non-project method from `listGatewayMethods()`, plus every declared instance method and family probe. */
const REGISTRY_NON_PROJECT_METHODS: readonly string[] = listGatewayMethods().filter(
  (method) => projectScopeOf(method)?.scope !== "project",
);

const ALL_NON_PROJECT_METHODS: readonly string[] = [
  ...new Set([...REGISTRY_NON_PROJECT_METHODS, ...INSTANCE_WIDE_METHODS, ...APP_PAGE_WRITE_METHODS, ...FAMILY_SAMPLES]),
];

function expectSameFenceDecision(heldScope: AppProjectScope, wideScope: AppProjectScope, method: string): void {
  expect(wideScope.ok, `project-fence ok mismatch on ${method}`).toBe(heldScope.ok);
  if (!heldScope.ok && !wideScope.ok) {
    expect(wideScope.error.code, `project-fence error.code mismatch on ${method}`).toBe(heldScope.error.code);
    expect(wideScope.error.details, `project-fence error.details mismatch on ${method}`).toEqual(
      heldScope.error.details,
    );
  } else if (heldScope.ok && wideScope.ok) {
    expect(wideScope.project, `project-fence project mismatch on ${method}`).toBe(heldScope.project);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("site-wide scope opens no non-project-scoped method for any app", () => {
  it("keeps the exact same method-gate and project-fence answers for this installation's apps across every registered non-project, instance-wide, and undeclared method", () => {
    expect(REGISTRY_NON_PROJECT_METHODS.length).toBeGreaterThan(100);
    const heldClient = { internal: { app: baseMark } };
    const wideClient = { internal: { app: siteWideMark } };
    const widenedParams = { allProjects: true, includeAllChats: true, siteWide: true };

    for (const method of ALL_NON_PROJECT_METHODS) {
      const heldGate = appMethodRefusal(method, baseMark, live);
      const wideGate = appMethodRefusal(method, siteWideMark, live);
      expect(wideGate, `method-fence mismatch on ${method}`).toEqual(heldGate);

      const heldScope = appProjectScope(method, widenedParams, heldClient, lookup);
      const wideScope = appProjectScope(method, widenedParams, wideClient, lookup);
      expectSameFenceDecision(heldScope, wideScope, method);
    }

    // Session mint/renew, siteWide.confirm, chat.answerFailed, and page writes remain refused to EVERY app, held or site-wide.
    for (const method of [
      ...APP_SESSION_METHODS,
      APP_SITE_WIDE_CONFIRM_METHOD,
      APP_ANSWER_FAILED_METHOD,
      ...APP_PAGE_WRITE_METHODS,
    ]) {
      expect(appMethodRefusal(method, baseMark, live)?.details, `held ${method}`).toEqual({
        code: APP_METHOD_REFUSED_CODE,
      });
      expect(appMethodRefusal(method, siteWideMark, live)?.details, `site-wide ${method}`).toEqual({
        code: APP_METHOD_REFUSED_CODE,
      });
    }
  });

  it("still refuses EVERY registered non-project, instance-wide, page-write, and undeclared method and instance events to a downloaded app even when siteWide: true", () => {
    vi.spyOn(installation, "appIsThisInstallations").mockReturnValue(false);
    const heldClient = { internal: { app: baseMark } };
    const wideClient = { internal: { app: siteWideMark } };
    const widenedParams = { allProjects: true, includeAllChats: true, siteWide: true };

    for (const method of ALL_NON_PROJECT_METHODS) {
      const heldGate = appMethodRefusal(method, baseMark, live);
      const wideGate = appMethodRefusal(method, siteWideMark, live);
      expect(heldGate, `downloaded held gate on ${method}`).not.toBeNull();
      expect(wideGate, `downloaded site-wide gate on ${method}`).toEqual(heldGate);

      const heldScope = appProjectScope(method, widenedParams, heldClient, lookup);
      const wideScope = appProjectScope(method, widenedParams, wideClient, lookup);
      expect(heldScope.ok, `downloaded held fence on ${method}`).toBe(false);
      expectSameFenceDecision(heldScope, wideScope, method);
    }

    for (const method of [
      ...APP_SESSION_METHODS,
      APP_SITE_WIDE_CONFIRM_METHOD,
      APP_ANSWER_FAILED_METHOD,
      ...APP_PAGE_WRITE_METHODS,
    ]) {
      expect(appMethodRefusal(method, baseMark, live)?.details, `downloaded held ${method}`).toEqual({
        code: APP_METHOD_REFUSED_CODE,
      });
      expect(appMethodRefusal(method, siteWideMark, live)?.details, `downloaded site-wide ${method}`).toEqual({
        code: APP_METHOD_REFUSED_CODE,
      });
    }

    // Instance-wide and approval/pairing events stay refused to downloaded apps even when siteWide: true.
    expect(appHearsEvent(siteWideMark, ["operator.approvals"], live)).toBe(false);
    expect(appHearsEvent(siteWideMark, ["operator.pairing"], live)).toBe(false);
    expect(appHearsPayload(siteWideMark, { ts: 1 }, lookup, "sentry")).toBe(false);
    expect(appHearsPayload(siteWideMark, { ts: 1 }, lookup, "projects.updated")).toBe(false);
    expect(appHearsPayload(siteWideMark, { ts: 1 }, lookup, "undeclared.event")).toBe(false);
  });
});
