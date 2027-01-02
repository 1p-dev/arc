/** @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  arcRowHelp,
  cleanSummaryFragment,
  describeUpdatesSection,
  formatLastChecked,
  formatModelDateRange,
  formatModelListDate,
  formatUpgradeCommand,
  formatVersionPlain,
  formatVersionTag,
  isKnownUpToDateForBoth,
  modelsRowHelp,
  modelsRowPhoneSummary,
  offlineNoticeBody,
  pendingModelsCardSummary,
  pendingModelsCardTitle,
  retiredModelLine,
  safeReleaseNotesUrl,
  usesComposeUpgradeCommand,
} from "@/components/updates/updates-copy";
import { GatewayRequestError } from "@/gateway/requestError";
import {
  applyPendingModelsUpdate,
  checkUpdatesNow,
  classifyThrownUpdatesError,
  classifyUpdatesError,
  parseApplyModelsResponse,
  parseModelsPreviewResult,
  parseUpdatesStatusEnvelope,
  parseUpdatesStatusSnapshot,
  previewPendingModelsUpdate,
  setUpdatesPolicy,
  UPDATES_APPLY_MODELS_METHOD,
  UPDATES_APPLY_MODELS_TIMEOUT_MS,
  UPDATES_CHECK_NOW_METHOD,
  UPDATES_CHECK_NOW_TIMEOUT_MS,
  UPDATES_PREVIEW_MODELS_METHOD,
  UPDATES_PREVIEW_MODELS_TIMEOUT_MS,
  type UpdatesStatusSnapshot,
} from "@/gateway/updatesApi";
import type { GatewayClient } from "@/gateway/client";

function sampleStatus(overrides: Partial<UpdatesStatusSnapshot> = {}): UpdatesStatusSnapshot {
  return {
    installKind: "compose",
    isHosted: false,
    currentArcVersion: "4.1.1",
    currentModelsDate: "2026-12-14T10:00:00Z",
    currentModelsSource: "bundled",
    currentModelsRevision: 242,
    policy: {
      arc: "notify",
      models: "notify",
      configuredArc: "notify",
      configuredModels: "notify",
      choiceSetAt: "2026-12-25T10:00:00Z",
      modelsLockedByEnv: false,
      pollingEnabled: true,
    },
    needsChoice: false,
    showChoiceNotice: false,
    choicePromptDismissedCount: 0,
    choicePromptHiddenUntil: null,
    checking: false,
    applyingModels: false,
    lastCheckedAt: "2026-12-25T11:56:00Z",
    lastError: null,
    lastErrorKind: null,
    pendingArc: null,
    pendingModels: null,
    helper: {
      installed: false,
      status: "not_installed",
      lastRunAt: null,
      rollback: null,
    },
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("updates copy and formatting helpers", () => {
  it("formats versions and the install.sh/upgrade.sh host command, rejecting non-semver versions", () => {
    expect(formatVersionPlain("v4.1.2")).toBe("4.1.2");
    expect(formatVersionPlain("4.1.2")).toBe("4.1.2");
    expect(formatVersionTag("4.1.2")).toBe("v4.1.2");
    expect(formatVersionTag("v4.1.2")).toBe("v4.1.2");
    expect(formatUpgradeCommand("4.1.2")).toBe("cd ~/arc && ./upgrade.sh v4.1.2");
    expect(formatUpgradeCommand("v4.1.2")).toBe("cd ~/arc && ./upgrade.sh v4.1.2");
    expect(formatUpgradeCommand("4.1.2-rc.1")).toBe("cd ~/arc && ./upgrade.sh v4.1.2-rc.1");
    expect(formatUpgradeCommand("4.1.2; rm -rf /")).toBeNull();
    expect(formatUpgradeCommand("4.1.2 && whoami")).toBeNull();
    expect(formatUpgradeCommand("latest")).toBeNull();
    expect(formatUpgradeCommand("")).toBeNull();
  });

  it("allows only HTTPS release-notes links on allowlisted hosts (github.com restricted to /1p-dev/, no creds or custom ports)", () => {
    expect(safeReleaseNotesUrl("https://github.com/1p-dev/arc/releases/tag/v4.1.2")).toBe(
      "https://github.com/1p-dev/arc/releases/tag/v4.1.2",
    );
    expect(safeReleaseNotesUrl("https://1p.dev/releases")).toBe("https://1p.dev/releases");
    expect(safeReleaseNotesUrl("https://updates.1p.dev/notes")).toBe("https://updates.1p.dev/notes");
    expect(safeReleaseNotesUrl("https://github.com/other-org/arc/releases/tag/v4.1.2")).toBeNull();
    expect(safeReleaseNotesUrl("https://github.com/1p-dev-fake/arc/releases")).toBeNull();
    const withCreds = new URL("https://updates.1p.dev/notes");
    withCreds.username = "u";
    withCreds.password = "p";
    expect(safeReleaseNotesUrl(withCreds.toString())).toBeNull();
    const withUserOnly = new URL("https://github.com/1p-dev/arc");
    withUserOnly.username = "u";
    expect(safeReleaseNotesUrl(withUserOnly.toString())).toBeNull();
    expect(safeReleaseNotesUrl("https://updates.1p.dev:8443/notes")).toBeNull();
    expect(safeReleaseNotesUrl("https://github.com:444/1p-dev/arc/releases/tag/v4.1.2")).toBeNull();
    expect(safeReleaseNotesUrl("http://github.com/1p-dev/arc/releases/tag/v4.1.2")).toBeNull();
    expect(safeReleaseNotesUrl("javascript:alert(1)")).toBeNull();
    expect(safeReleaseNotesUrl("https://evil.example.com/notes")).toBeNull();
    expect(safeReleaseNotesUrl(null)).toBeNull();
  });

  it("formats model list dates and date ranges cleanly without revision numbers", () => {
    expect(formatModelListDate("2026-12-14T11:32:40Z")).toBe("14 Dec 2026");
    expect(formatModelListDate("2026-12-24")).toBe("24 Dec 2026");
    expect(formatModelListDate("not-a-date")).toBeNull();
    expect(formatModelDateRange("2026-12-14T11:32:40Z", "2026-12-24T11:32:40Z")).toBe("14 Dec → 24 Dec 2026");
    expect(formatModelDateRange("2026-12-28T11:32:40Z", "2027-01-04T11:32:40Z")).toBe("28 Dec 2026 → 4 Jan 2027");
    expect(formatModelDateRange(null, "2026-12-24T11:32:40Z")).toBe("24 Dec 2026");
    expect(formatModelDateRange(null, null)).toBeNull();
  });

  it("formats relative last-checked timestamps with exact minutes under an hour", () => {
    const now = Date.parse("2026-12-25T12:00:00Z");
    expect(formatLastChecked("2026-12-25T11:59:40Z", now)).toBe("just now");
    expect(formatLastChecked("2026-12-25T11:59:00Z", now)).toBe("1 minute ago");
    expect(formatLastChecked("2026-12-25T11:56:00Z", now)).toBe("4 minutes ago");
    expect(formatLastChecked("2026-12-25T10:45:00Z", now)).toBe("an hour ago");
    expect(formatLastChecked(null, now)).toBeNull();
  });

  it("formats waiting model list copy without long dashes or untrue download claims", () => {
    expect(cleanSummaryFragment("4 models added — 1 retired.")).toBe("4 models added: 1 retired");
    expect(cleanSummaryFragment("   ")).toBeNull();
    expect(pendingModelsCardTitle("2026-12-24T11:32:40Z")).toBe("Model list from 24 Dec 2026 is ready");
    expect(pendingModelsCardTitle(null)).toBe("New model list is ready");
    expect(pendingModelsCardSummary("4 models added, 1 retired")).toBe("4 models added, 1 retired.");
    expect(pendingModelsCardSummary(null)).toBeNull();
  });

  it("describes the Updates section header accurately for every state", () => {
    const now = Date.parse("2026-12-25T12:00:00Z");

    expect(describeUpdatesSection(sampleStatus({ isHosted: true }), now)).toEqual({ kind: "none" });
    expect(describeUpdatesSection(sampleStatus({ needsChoice: true }), now)).toEqual({
      kind: "plain",
      text: "Not chosen yet. New versions and notices wait until you choose.",
    });

    const bothOff = sampleStatus({
      policy: {
        ...sampleStatus().policy,
        arc: "off",
        models: "off",
        configuredArc: "off",
        configuredModels: "off",
        pollingEnabled: false,
      },
    });
    expect(describeUpdatesSection(bothOff, now)).toEqual({
      kind: "plain",
      text: "Checks are off. Press Check now to check once.",
    });

    // Up to date ONLY when known for both (neither off/locked, last check succeeded, nothing waiting).
    expect(isKnownUpToDateForBoth(sampleStatus())).toBe(true);
    expect(describeUpdatesSection(sampleStatus(), now)).toEqual({
      kind: "plain",
      text: "Up to date (Arc v4.1.1, model list 14 Dec 2026) · Last checked 4 minutes ago.",
    });

    // One side off: NOT known up to date for both -> falls back to feed line (models off omits models.1p.dev).
    const modelsOff = sampleStatus({
      policy: { ...sampleStatus().policy, models: "off", configuredModels: "off" },
    });
    expect(isKnownUpToDateForBoth(modelsOff)).toBe(false);
    expect(describeUpdatesSection(modelsOff, now)).toEqual({
      kind: "feed",
      includesModels: false,
      lastChecked: "4 minutes ago",
    });

    // Locked by env: NOT known up to date for both, and omits models.1p.dev.
    const locked = sampleStatus({
      policy: { ...sampleStatus().policy, models: "off", modelsLockedByEnv: true },
    });
    expect(isKnownUpToDateForBoth(locked)).toBe(false);
    expect(describeUpdatesSection(locked, now)).toEqual({
      kind: "feed",
      includesModels: false,
      lastChecked: "4 minutes ago",
    });

    // Last check failed: NOT known up to date for both; names both hosts while models are enabled.
    const errored = sampleStatus({ lastError: "offline", lastErrorKind: "network" });
    expect(isKnownUpToDateForBoth(errored)).toBe(false);
    expect(describeUpdatesSection(errored, now)).toEqual({
      kind: "feed",
      includesModels: true,
      lastChecked: "4 minutes ago",
    });

    // Never checked: feed line without "Last checked".
    const neverChecked = sampleStatus({ lastCheckedAt: null });
    expect(isKnownUpToDateForBoth(neverChecked)).toBe(false);
    expect(describeUpdatesSection(neverChecked, now)).toEqual({
      kind: "feed",
      includesModels: true,
      lastChecked: null,
    });
  });

  it("writes accurate Arc and Model list row help for every policy and source", () => {
    expect(arcRowHelp(sampleStatus({ isHosted: true }))).toBe("Managed by your hosting platform.");
    expect(arcRowHelp(sampleStatus({ needsChoice: true }))).toBe("Currently running v4.1.1.");
    expect(arcRowHelp(sampleStatus())).toBe(
      "Currently running v4.1.1. Checks for newer signed releases and notices from 1p, and shows the upgrade command.",
    );
    expect(
      arcRowHelp(sampleStatus({ policy: { ...sampleStatus().policy, arc: "off", configuredArc: "off" } })),
    ).toBe("Currently running v4.1.1. No checks for new versions, and no notices from 1p.");

    expect(modelsRowHelp(sampleStatus())).toBe(
      "Using the 14 Dec 2026 model list (shipped with Arc). Applies live with no restart once approved.",
    );
    expect(
      modelsRowHelp(
        sampleStatus({
          currentModelsSource: "cache",
          currentModelsDate: "2026-12-24T11:00:00Z",
          policy: { ...sampleStatus().policy, models: "auto", configuredModels: "auto" },
        }),
      ),
    ).toBe("Using the 24 Dec 2026 model list. New lists are applied automatically, with no restart.");
    expect(
      modelsRowHelp(
        sampleStatus({
          currentModelsDate: null,
          policy: { ...sampleStatus().policy, models: "off", configuredModels: "off" },
        }),
      ),
    ).toBe("Using the model list shipped with Arc. New lists aren't checked for.");
    expect(
      modelsRowHelp(
        sampleStatus({
          needsChoice: true,
          policy: { ...sampleStatus().policy, arc: "off", models: "auto", configuredArc: null, configuredModels: null },
        }),
      ),
    ).toBe(
      "Using the 14 Dec 2026 model list (shipped with Arc). New lists are applied automatically, with no restart.",
    );
    expect(
      modelsRowHelp(
        sampleStatus({
          needsChoice: true,
          policy: { ...sampleStatus().policy, arc: "off", models: "off", modelsLockedByEnv: true },
        }),
      ),
    ).toBe(
      "Using the 14 Dec 2026 model list (shipped with Arc). Turned off by PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off in this installation's environment.",
    );
    expect(
      modelsRowPhoneSummary(
        sampleStatus({
          needsChoice: true,
          policy: { ...sampleStatus().policy, arc: "off", models: "auto", configuredArc: null, configuredModels: null },
        }),
      ),
    ).toBe("14 Dec 2026 list");
    expect(
      modelsRowPhoneSummary(
        sampleStatus({
          needsChoice: true,
          policy: { ...sampleStatus().policy, arc: "off", models: "off", modelsLockedByEnv: true },
        }),
      ),
    ).toBeNull();

    expect(
      modelsRowPhoneSummary(
        sampleStatus({
          pendingModels: {
            revision: 244,
            publishedAt: "2026-12-24T11:00:00Z",
            url: "https://models.1p.dev/models/index.json",
            sha256: "a".repeat(64),
            summary: null,
          },
        }),
      ),
    ).toBe("14 Dec 2026 list · 24 Dec update ready");
  });

  it("includes scheduled-retry copy in the offline notice only when pollingEnabled is true", () => {
    expect(offlineNoticeBody(sampleStatus())).toBe(
      "Keeping Arc v4.1.1 and the 14 Dec 2026 model list. The next scheduled check will try again automatically.",
    );
    expect(
      offlineNoticeBody(sampleStatus({ policy: { ...sampleStatus().policy, pollingEnabled: false } })),
    ).toBe("Keeping Arc v4.1.1 and the 14 Dec 2026 model list.");
  });

  it("formats retired model explanations truthfully without percentages", () => {
    expect(retiredModelLine({ successorName: "Claude Opus 5.6", costsMore: true })).toBe(
      "Pinned chats move to Claude Opus 5.6 on the same account (costs more, or uses up a plan faster). If that account doesn't have it, the chat stops and asks.",
    );
    expect(retiredModelLine({ successorName: "Claude Sonnet 5.6", costsMore: false })).toBe(
      "Pinned chats move to Claude Sonnet 5.6 on the same account. If that account doesn't have it, the chat stops and asks.",
    );
    expect(retiredModelLine({ successorName: null, costsMore: false })).toBe(
      "Pinned chats stop on their next message and ask what to pick.",
    );
  });
});

describe("updates wire parsers and error classifier", () => {
  it("parses valid snapshots and rejects hostile/malformed payloads", () => {
    const valid = sampleStatus();
    expect(parseUpdatesStatusSnapshot(valid)).toEqual(valid);
    expect(parseUpdatesStatusEnvelope({ status: valid })).toEqual(valid);

    for (const hostile of [null, "str", 42, [], {}, { isHosted: "no" }, { isHosted: false, currentArcVersion: "" }]) {
      expect(parseUpdatesStatusSnapshot(hostile)).toBeNull();
      expect(parseUpdatesStatusEnvelope(hostile)).toBeNull();
    }
  });

  it("parses preview and apply responses defensively", () => {
    expect(parseModelsPreviewResult({ upToDate: false, currentRevision: 242, availableRevision: 244 })).toEqual({
      upToDate: false,
      currentModelsDate: null,
      availableModelsDate: null,
      currentRevision: 242,
      availableRevision: 244,
      summary: null,
      added: [],
      updated: [],
      retired: [],
      news: [],
    });
    expect(parseModelsPreviewResult({ upToDate: "nope" })).toBeNull();

    const validStatus = sampleStatus();
    expect(
      parseApplyModelsResponse({
        applied: true,
        revision: 244,
        previousRevision: 242,
        changedProviders: ["anthropic"],
        status: validStatus,
      }),
    ).toEqual({
      applied: true,
      revision: 244,
      previousRevision: 242,
      changedProviders: ["anthropic"],
      status: validStatus,
    });
    expect(parseApplyModelsResponse({ applied: true })).toBeNull();
  });

  it("maps runtime error details codes to clear owner-facing messages", () => {
    expect(
      classifyUpdatesError({ code: "INVALID_REQUEST", message: "refused", details: { code: "owner_only" } }, "save"),
    ).toEqual({
      code: "owner_only",
      message: "Only the installation owner can change update settings. Your choice was not saved.",
    });
    expect(
      classifyUpdatesError({ code: "INVALID_REQUEST", message: "refused", details: { code: "hosted_managed" } }, "save"),
    ).toEqual({
      code: "hosted_managed",
      message: "Hosted installation updates are managed by your hosting platform.",
    });
    expect(
      classifyUpdatesError({ code: "INVALID_REQUEST", message: "refused", details: { code: "owner_only" } }, "preview"),
    ).toEqual({
      code: "owner_only",
      message: "Only the installation owner can review model list updates.",
    });
    for (const ctx of ["check", "preview", "apply"] as const) {
      expect(
        classifyUpdatesError(
          { code: "INVALID_REQUEST", message: "Choose first", details: { kind: "invalid", code: "choice_required" } as never },
          ctx,
        ),
      ).toEqual({
        code: "choice_required",
        message: "Choose your update settings first.",
      });
    }
    expect(
      classifyUpdatesError({ code: "INVALID_REQUEST", message: "refused", details: { code: "env_disabled" } }, "apply"),
    ).toEqual({
      code: "env_disabled",
      message: "Turned off by PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off in this installation's environment.",
    });
    expect(
      classifyUpdatesError(
        { code: "INVALID_REQUEST", message: "Model list updates are turned off.", details: { kind: "invalid", code: "models_disabled" } as never },
        "preview",
      ),
    ).toEqual({
      code: "models_disabled",
      message: "Model list updates are turned off.",
    });
    expect(
      classifyUpdatesError(
        { code: "INVALID_REQUEST", message: "bad sig", details: { kind: "signature" } as never },
        "preview",
      ),
    ).toEqual({
      code: "signature",
      message: "What was downloaded couldn't be verified. Nothing was changed.",
    });
  });

  it("distinguishes not_connected from timeout/connection_lost and unreadable replies", async () => {
    // Only not_connected proves nothing was sent.
    expect(classifyThrownUpdatesError(new GatewayRequestError("Not connected", "not_connected"), "save")).toEqual({
      code: "not_connected",
      message: "Not connected to the runtime. Your choice was not saved.",
    });
    expect(classifyThrownUpdatesError(new GatewayRequestError("Not connected", "not_connected"), "apply")).toEqual({
      code: "not_connected",
      message: "Not connected to the runtime. Nothing was changed.",
    });

    // Timeout and connection_lost may have succeeded on the runtime.
    for (const reason of ["timeout", "connection_lost"] as const) {
      const err = new GatewayRequestError("no answer", reason);
      expect(classifyThrownUpdatesError(err, "save")).toEqual({
        code: reason,
        message: "No answer from Arc. Your choice may have been saved. Check it here once Arc is connected again.",
      });
      expect(classifyThrownUpdatesError(err, "apply")).toEqual({
        code: reason,
        message: "No answer from Arc. The model list may have been updated. Check it here once Arc is connected again.",
      });
      for (const ctx of ["dismiss", "check", "preview"] as const) {
        expect(classifyThrownUpdatesError(err, ctx)).toEqual({
          code: reason,
          message: "No answer from Arc. Try again in a moment.",
        });
      }
    }

    // Unreadable ok: true replies on save/apply never claim "was not saved" or "Nothing was changed".
    const weirdGateway = {
      request: vi.fn(async () => ({ ok: true, payload: { malformed: true } })),
    } as unknown as GatewayClient;
    const saveRes = await setUpdatesPolicy(weirdGateway, { arc: "notify", models: "notify" });
    expect(saveRes.ok).toBe(false);
    if (!saveRes.ok) {
      expect(saveRes.message).not.toContain("was not saved");
      expect(saveRes.message).toContain("may have been saved");
    }
    const applyRes = await applyPendingModelsUpdate(weirdGateway);
    expect(applyRes.ok).toBe(false);
    if (!applyRes.ok) {
      expect(applyRes.message).not.toContain("Nothing was changed");
      expect(applyRes.message).toContain("may have been updated");
    }
  });

  it("passes longer request timeouts for checkNow, previewModels, and applyModels", async () => {
    const req = vi.fn(async () => ({ ok: true, payload: { status: sampleStatus() } }));
    const gw = { request: req } as unknown as GatewayClient;

    await checkUpdatesNow(gw);
    expect(req).toHaveBeenCalledWith(UPDATES_CHECK_NOW_METHOD, {}, { timeoutMs: UPDATES_CHECK_NOW_TIMEOUT_MS });
    expect(UPDATES_CHECK_NOW_TIMEOUT_MS).toBeGreaterThan(60_000);

    await previewPendingModelsUpdate(gw);
    expect(req).toHaveBeenCalledWith(UPDATES_PREVIEW_MODELS_METHOD, {}, { timeoutMs: UPDATES_PREVIEW_MODELS_TIMEOUT_MS });
    expect(UPDATES_PREVIEW_MODELS_TIMEOUT_MS).toBeGreaterThan(60_000);

    await applyPendingModelsUpdate(gw);
    expect(req).toHaveBeenCalledWith(UPDATES_APPLY_MODELS_METHOD, {}, { timeoutMs: UPDATES_APPLY_MODELS_TIMEOUT_MS });
    expect(UPDATES_APPLY_MODELS_TIMEOUT_MS).toBeGreaterThan(60_000);
  });

  it("never claims Up to date while checking is true or for 0.0.0 / -dev source builds", () => {
    const now = Date.parse("2026-12-25T12:00:00Z");
    const checkingStatus = sampleStatus({ checking: true });
    expect(isKnownUpToDateForBoth(checkingStatus)).toBe(false);
    expect(describeUpdatesSection(checkingStatus, now)).toEqual({
      kind: "feed",
      includesModels: true,
      lastChecked: "4 minutes ago",
    });

    for (const devVersion of ["", "0.0.0", "4.1.1-dev", "4.1.1-dev.12", "4.1.1-dev-abc"]) {
      const devStatus = sampleStatus({ currentArcVersion: devVersion });
      expect(isKnownUpToDateForBoth(devStatus)).toBe(false);
      expect(describeUpdatesSection(devStatus, now)).toEqual({
        kind: "feed",
        includesModels: true,
        lastChecked: "4 minutes ago",
      });
    }
  });

  it("drops pendingArc from wire status when pendingArc.version is not exact semver", () => {
    const baseArc = {
      releasedAt: "2026-12-24",
      summary: "Fixes.",
      releaseNotesUrl: null,
      minDockerEngine: null,
      minDockerCompose: null,
      requiresManualUpgrade: false,
      manualReason: null,
      url: "https://updates.1p.dev/arc/4.1.2.json",
      sha256: "a".repeat(64),
    };
    expect(
      parseUpdatesStatusSnapshot(sampleStatus({ pendingArc: { ...baseArc, version: "4.1.2-rc.1" } }))?.pendingArc
        ?.version,
    ).toBe("4.1.2-rc.1");

    for (const badVersion of ["4.1.2; rm -rf /", "v4.1.2", "4.1.2 && id", "latest"]) {
      const parsed = parseUpdatesStatusSnapshot(sampleStatus({ pendingArc: { ...baseArc, version: badVersion } }));
      expect(parsed).not.toBeNull();
      expect(parsed?.pendingArc).toBeNull();
    }
  });

  it("classifies only the runtime's missing scope: prefix as owner_only", () => {
    expect(
      classifyUpdatesError({ code: "INVALID_REQUEST", message: "missing scope: operator.admin" }, "save"),
    ).toEqual({
      code: "owner_only",
      message: "You don't have permission to change update settings. Your choice was not saved.",
    });

    for (const msg of [
      "Proxy returned HTTP 403 Forbidden",
      "Upstream unauthorized token",
      "Redirect target not allowed",
      "Unexpected error mentioning missing scope in text",
    ]) {
      expect(classifyUpdatesError({ code: "INVALID_REQUEST", message: msg }, "check")).toEqual({
        code: "unknown",
        message: msg,
      });
    }
  });

  it("parses installKind leniently and limits ./upgrade.sh wording strictly to compose", () => {
    const rawCompose = sampleStatus({ installKind: "compose" });
    expect(parseUpdatesStatusSnapshot(rawCompose)?.installKind).toBe("compose");
    expect(usesComposeUpgradeCommand(rawCompose)).toBe(true);
    expect(arcRowHelp(rawCompose)).toBe(
      "Currently running v4.1.1. Checks for newer signed releases and notices from 1p, and shows the upgrade command.",
    );

    for (const kind of ["source", "package"] as const) {
      const parsed = parseUpdatesStatusSnapshot(sampleStatus({ installKind: kind }));
      expect(parsed?.installKind).toBe(kind);
      expect(usesComposeUpgradeCommand(parsed!)).toBe(false);
      expect(arcRowHelp(parsed!)).toBe(
        "Currently running v4.1.1. Checks for newer signed releases and notices from 1p.",
      );
    }

    // Missing or unknown installKind parses to null and never shows the compose command wording.
    const withoutKind: Record<string, unknown> = { ...sampleStatus() };
    delete withoutKind.installKind;
    const parsedMissing = parseUpdatesStatusSnapshot(withoutKind);
    expect(parsedMissing).not.toBeNull();
    expect(parsedMissing?.installKind).toBeNull();
    expect(usesComposeUpgradeCommand(parsedMissing!)).toBe(false);
    expect(arcRowHelp(parsedMissing!)).toBe(
      "Currently running v4.1.1. Checks for newer signed releases and notices from 1p.",
    );
  });
});
