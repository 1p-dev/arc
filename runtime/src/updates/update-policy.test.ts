import { afterEach, describe, expect, it, vi } from "vitest";
import { MODEL_CATALOGUE_REFRESH_ENV } from "../catalog/catalogue-refresh.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import {
  applyChoicePromptDismissal,
  CHOICE_PROMPT_SNOOZE_MS,
  resolveUpdatePolicy,
  type ChoicePromptSnoozeState,
} from "./update-policy.js";

const DAY_MS = 24 * 60 * 60 * 1000;

afterEach(() => {
  vi.useRealTimers();
});

describe("update policy resolution", () => {
  it("defaults unasked self-hosted installations to automatic models with Arc off, and stops under env lock", () => {
    const policy = resolveUpdatePolicy({
      cfg: {},
      env: {},
      isHosted: false,
      nowMs: Date.UTC(2026, 11, 25, 14, 0, 0),
    });

    expect(policy).toEqual({
      isHosted: false,
      needsChoice: true,
      showChoiceNotice: true,
      configuredArc: null,
      configuredModels: null,
      choiceSetAt: null,
      arcMode: "off",
      modelsMode: "auto",
      modelsLockedByEnv: false,
      helperInstalled: false,
      pollingEnabled: true,
    });

    const envLocked = resolveUpdatePolicy({
      cfg: {},
      env: { [MODEL_CATALOGUE_REFRESH_ENV]: "off" },
      isHosted: false,
      nowMs: Date.UTC(2026, 11, 25, 14, 0, 0),
    });
    expect(envLocked.needsChoice).toBe(true);
    expect(envLocked.arcMode).toBe("off");
    expect(envLocked.modelsMode).toBe("off");
    expect(envLocked.modelsLockedByEnv).toBe(true);
    expect(envLocked.pollingEnabled).toBe(false);
  });

  it("ignores legacy npm-era update fields when deciding whether the owner has chosen", () => {
    const cfg: PlayerOneConfig = {
      update: {
        channel: "stable",
        checkOnStart: true,
        auto: { enabled: true },
      },
    };
    const policy = resolveUpdatePolicy({
      cfg,
      env: {},
      isHosted: false,
      nowMs: Date.UTC(2026, 11, 25, 14, 0, 0),
    });

    expect(policy.needsChoice).toBe(true);
    expect(policy.showChoiceNotice).toBe(true);
    expect(policy.arcMode).toBe("off");
    expect(policy.modelsMode).toBe("auto");
    expect(policy.pollingEnabled).toBe(true);
  });

  it("handles first-notice × snooze with fake timers: hides for 7 days, returns once, then stays hidden while keeping needsChoice true", () => {
    vi.useFakeTimers();
    const startMs = Date.UTC(2026, 11, 25, 14, 0, 0);
    vi.setSystemTime(startMs);

    let snooze: ChoicePromptSnoozeState = {
      choicePromptDismissedCount: 0,
      choicePromptHiddenUntil: null,
    };

    // Initial unasked state: visible, models auto, Arc off.
    let policy = resolveUpdatePolicy({ cfg: {}, env: {}, isHosted: false, snooze, nowMs: Date.now() });
    expect(policy.needsChoice).toBe(true);
    expect(policy.showChoiceNotice).toBe(true);
    expect(policy.arcMode).toBe("off");
    expect(policy.modelsMode).toBe("auto");
    expect(policy.pollingEnabled).toBe(true);

    // First ×: hides for 7 days, never records a permanent no.
    snooze = applyChoicePromptDismissal(snooze, Date.now());
    expect(snooze.choicePromptDismissedCount).toBe(1);
    expect(snooze.choicePromptHiddenUntil).toBe(new Date(startMs + CHOICE_PROMPT_SNOOZE_MS).toISOString());

    policy = resolveUpdatePolicy({ cfg: {}, env: {}, isHosted: false, snooze, nowMs: Date.now() });
    expect(policy.needsChoice).toBe(true);
    expect(policy.showChoiceNotice).toBe(false);
    expect(policy.arcMode).toBe("off");
    expect(policy.modelsMode).toBe("auto");
    expect(policy.pollingEnabled).toBe(true);

    // Duplicate × click in a second tab before 7 days pass does not consume the return-once snooze.
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    snooze = applyChoicePromptDismissal(snooze, Date.now());
    expect(snooze.choicePromptDismissedCount).toBe(1);
    expect(snooze.choicePromptHiddenUntil).toBe(new Date(startMs + CHOICE_PROMPT_SNOOZE_MS).toISOString());

    // Just before 7 days: still hidden.
    vi.setSystemTime(startMs + 7 * DAY_MS - 1_000);
    policy = resolveUpdatePolicy({ cfg: {}, env: {}, isHosted: false, snooze, nowMs: Date.now() });
    expect(policy.needsChoice).toBe(true);
    expect(policy.showChoiceNotice).toBe(false);
    expect(policy.pollingEnabled).toBe(true);

    // At 7 days: notice comes back ONCE.
    vi.setSystemTime(startMs + 7 * DAY_MS);
    policy = resolveUpdatePolicy({ cfg: {}, env: {}, isHosted: false, snooze, nowMs: Date.now() });
    expect(policy.needsChoice).toBe(true);
    expect(policy.showChoiceNotice).toBe(true);
    expect(policy.pollingEnabled).toBe(true);

    // Second × after the one-week return: stays hidden on Home while needsChoice remains true.
    snooze = applyChoicePromptDismissal(snooze, Date.now());
    expect(snooze.choicePromptDismissedCount).toBe(2);
    expect(snooze.choicePromptHiddenUntil).toBeNull();

    vi.advanceTimersByTime(30 * DAY_MS);
    policy = resolveUpdatePolicy({ cfg: {}, env: {}, isHosted: false, snooze, nowMs: Date.now() });
    expect(policy.needsChoice).toBe(true);
    expect(policy.showChoiceNotice).toBe(false);
    expect(policy.arcMode).toBe("off");
    expect(policy.modelsMode).toBe("auto");
    expect(policy.pollingEnabled).toBe(true);
  });

  it("keeps models automatic when a saved choice specifies only Arc versions", () => {
    const arcNotifyOnly = resolveUpdatePolicy({
      cfg: { update: { arc: "notify" } },
      env: {},
      isHosted: false,
    });
    expect(arcNotifyOnly.needsChoice).toBe(false);
    expect(arcNotifyOnly.arcMode).toBe("notify");
    expect(arcNotifyOnly.modelsMode).toBe("auto");
    expect(arcNotifyOnly.pollingEnabled).toBe(true);

    const arcOffOnly = resolveUpdatePolicy({
      cfg: { update: { arc: "off" } },
      env: {},
      isHosted: false,
    });
    expect(arcOffOnly.needsChoice).toBe(false);
    expect(arcOffOnly.arcMode).toBe("off");
    expect(arcOffOnly.modelsMode).toBe("auto");
    expect(arcOffOnly.pollingEnabled).toBe(true);

    const arcOffOnlyEnvLocked = resolveUpdatePolicy({
      cfg: { update: { arc: "off" } },
      env: { [MODEL_CATALOGUE_REFRESH_ENV]: "off" },
      isHosted: false,
    });
    expect(arcOffOnlyEnvLocked.modelsMode).toBe("off");
    expect(arcOffOnlyEnvLocked.modelsLockedByEnv).toBe(true);
    expect(arcOffOnlyEnvLocked.pollingEnabled).toBe(false);
  });

  it("evaluates every self-hosted (arc × models) choice combination and env lock", () => {
    const choiceSetAt = "2026-12-25T14:00:00.000Z";

    // Both off ("Turn both off"): needsChoice false, polling off.
    const bothOff = resolveUpdatePolicy({
      cfg: { update: { arc: "off", models: "off", choiceSetAt } },
      env: {},
      isHosted: false,
    });
    expect(bothOff.needsChoice).toBe(false);
    expect(bothOff.showChoiceNotice).toBe(false);
    expect(bothOff.arcMode).toBe("off");
    expect(bothOff.modelsMode).toBe("off");
    expect(bothOff.pollingEnabled).toBe(false);

    // Models auto, Arc off: polling enabled.
    const modelsAuto = resolveUpdatePolicy({
      cfg: { update: { arc: "off", models: "auto", choiceSetAt } },
      env: {},
      isHosted: false,
    });
    expect(modelsAuto.arcMode).toBe("off");
    expect(modelsAuto.modelsMode).toBe("auto");
    expect(modelsAuto.pollingEnabled).toBe(true);

    // Arc notify, models off: polling enabled.
    const arcNotify = resolveUpdatePolicy({
      cfg: { update: { arc: "notify", models: "off", choiceSetAt } },
      env: {},
      isHosted: false,
    });
    expect(arcNotify.arcMode).toBe("notify");
    expect(arcNotify.modelsMode).toBe("off");
    expect(arcNotify.pollingEnabled).toBe(true);

    // Arc auto without host helper degrades safely to notify.
    const arcAutoNoHelper = resolveUpdatePolicy({
      cfg: { update: { arc: "auto", models: "notify", choiceSetAt } },
      env: {},
      isHosted: false,
      helperInstalled: false,
    });
    expect(arcAutoNoHelper.configuredArc).toBe("auto");
    expect(arcAutoNoHelper.arcMode).toBe("notify");
    expect(arcAutoNoHelper.modelsMode).toBe("notify");
    expect(arcAutoNoHelper.helperInstalled).toBe(false);
    expect(arcAutoNoHelper.pollingEnabled).toBe(true);

    // Arc auto with host helper stays auto.
    const arcAutoWithHelper = resolveUpdatePolicy({
      cfg: { update: { arc: "auto", models: "auto", choiceSetAt } },
      env: {},
      isHosted: false,
      helperInstalled: true,
    });
    expect(arcAutoWithHelper.arcMode).toBe("auto");
    expect(arcAutoWithHelper.helperInstalled).toBe(true);

    // PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off locks models off; polling stays on only if Arc checks are enabled.
    const envLockedModelsOnly = resolveUpdatePolicy({
      cfg: { update: { arc: "off", models: "auto", choiceSetAt } },
      env: { [MODEL_CATALOGUE_REFRESH_ENV]: "off" },
      isHosted: false,
    });
    expect(envLockedModelsOnly.modelsLockedByEnv).toBe(true);
    expect(envLockedModelsOnly.modelsMode).toBe("off");
    expect(envLockedModelsOnly.pollingEnabled).toBe(false);

    const envLockedArcNotify = resolveUpdatePolicy({
      cfg: { update: { arc: "notify", models: "auto", choiceSetAt } },
      env: { [MODEL_CATALOGUE_REFRESH_ENV]: "off" },
      isHosted: false,
    });
    expect(envLockedArcNotify.modelsLockedByEnv).toBe(true);
    expect(envLockedArcNotify.modelsMode).toBe("off");
    expect(envLockedArcNotify.arcMode).toBe("notify");
    expect(envLockedArcNotify.pollingEnabled).toBe(true);
  });

  it("keeps hosted installations on platform upgrades and automatic models without asking", () => {
    const hosted = resolveUpdatePolicy({
      cfg: {},
      env: {},
      isHosted: true,
    });
    expect(hosted).toEqual({
      isHosted: true,
      needsChoice: false,
      showChoiceNotice: false,
      configuredArc: null,
      configuredModels: null,
      choiceSetAt: null,
      arcMode: "platform",
      modelsMode: "auto",
      modelsLockedByEnv: false,
      helperInstalled: false,
      pollingEnabled: true,
    });

    const hostedEnvOff = resolveUpdatePolicy({
      cfg: {},
      env: { [MODEL_CATALOGUE_REFRESH_ENV]: "off" },
      isHosted: true,
    });
    expect(hostedEnvOff.arcMode).toBe("platform");
    expect(hostedEnvOff.modelsMode).toBe("off");
    expect(hostedEnvOff.modelsLockedByEnv).toBe(true);
    expect(hostedEnvOff.pollingEnabled).toBe(true);
  });

  it("keeps polling off inside Vitest unless explicitly enabled", () => {
    const blocked = resolveUpdatePolicy({
      cfg: { update: { arc: "notify", models: "auto", choiceSetAt: "2026-12-25T14:00:00Z" } },
      env: { VITEST: "true" },
      isHosted: false,
    });
    expect(blocked.pollingEnabled).toBe(false);

    const enabledByEnv = resolveUpdatePolicy({
      cfg: { update: { arc: "notify", models: "auto", choiceSetAt: "2026-12-25T14:00:00Z" } },
      env: { VITEST: "true", [MODEL_CATALOGUE_REFRESH_ENV]: "on" },
      isHosted: false,
    });
    expect(enabledByEnv.pollingEnabled).toBe(true);
  });
});
