import {
  signInRemainingTone,
  type SignInUsageTone,
} from "@/components/settings/machine-sign-in/sign-in-helpers";
import type {
  HarnessCoderOverviewRow,
  MachineListItem,
  MachineQuotaGroup,
  MachineQuotaSnapshot,
  MachineSignInRecord,
} from "@/gateway/harnessManager";
import type { HarnessPoolView, HarnessTransportMode } from "@/gateway/harnessPool";
import {
  extractGroupBuckets,
  formatQuotaReset,
  machineConnectionKind,
  quotaNotReportedText,
  shortQuotaGroupName,
} from "./machines-model";
import { computerName, splitSignedInComputers } from "./signed-in-machines-model";

export type MachineOsInfo = {
  label: string;
  isWindows: boolean;
  /** True only when `machine.platform` authoritatively reported a known OS (matches runtime reauth guard). */
  osKnown: boolean;
  supportsMultipleSignIns: boolean;
  defaultStoreId: "default" | "file";
};

export type InstallEvidence =
  | { kind: "running"; version?: string }
  | { kind: "probe-ok"; version?: string }
  | { kind: "probe-not-installed" }
  | { kind: "recorded-installed"; checkedAt?: number; version?: string }
  | { kind: "recorded-not-installed"; checkedAt?: number }
  | { kind: "not-checked" };

export type HarnessInventoryInstance = {
  machineName: string;
  nodeId?: string;
  machineKind: MachineListItem["kind"];
  osLabel: string;
  isWindows: boolean;
  osKnown: boolean;
  supportsMultipleSignIns: boolean;
  defaultStoreId: "default" | "file";
  online: boolean;
  connectionKind: "online" | "offline" | "ssh" | "damaged";
  damage?: string;
  installed: boolean;
  installEvidence: InstallEvidence;
  version?: string;
  extensionNotInstalled?: boolean;
  missingExtensionHint?: string;
  runningCount: number;
  staleSessions: number;
  firstRunningSessionKey?: string;
  signIns: MachineSignInRecord[];
};

export type SignInQuotaTone = SignInUsageTone;

export type SignInQuotaSegment = {
  text: string;
  tone: SignInQuotaTone;
};

export type SignInQuotaLine = {
  text: string;
  tone: SignInQuotaTone;
  segments: SignInQuotaSegment[];
};

export type SignInQuotaBucketReading = {
  remainingPercent: number;
  text: string;
  tone: SignInQuotaTone;
};

export type SignInQuotaGroupReading = {
  id: string;
  name: string;
  weekly?: SignInQuotaBucketReading;
  fiveHour?: SignInQuotaBucketReading;
};

export function readSignInQuotaGroup(group: MachineQuotaGroup, now: number): SignInQuotaGroupReading {
  const { weekly, fiveHour } = extractGroupBuckets(group);
  const groupMin = Math.round(group.minRemainingPercent);
  const bucketHolding = (pct: number) =>
    group.holdingStarts === true && (group.buckets.length <= 1 || pct <= groupMin);

  const readBucket = (
    bucket: { remainingPercent: number; resetAt?: number } | undefined,
    suffix: "left this week" | "left in 5h",
  ): SignInQuotaBucketReading | undefined => {
    if (!bucket) return undefined;
    const pct = Math.max(0, Math.min(100, Math.round(bucket.remainingPercent)));
    const reset = pct <= 20 ? formatQuotaReset(bucket.resetAt, now) : null;
    return {
      remainingPercent: pct,
      text: `${pct}% ${suffix}${reset ? ` (resets ${reset})` : ""}`,
      tone: signInRemainingTone({ remainingPercent: pct, holdingStarts: bucketHolding(pct) }),
    };
  };

  return {
    id: group.id,
    name: shortQuotaGroupName(group.name),
    weekly: readBucket(weekly, "left this week"),
    fiveHour: readBucket(fiveHour, "left in 5h"),
  };
}

export type OfflineNextAction = {
  text: string;
  showDevicesLink: boolean;
};

export type ReauthEligibility =
  | { allowed: true }
  | { allowed: false; reason: string };

export type HarnessSetupTarget = {
  harnessId: string;
  harnessLabel: string;
  isMachineSignIn: boolean;
  defaultMachine?: string;
  initialMode?: "default" | "extra-home";
};

const SIGN_IN_HOME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isValidSignInHomeName(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length === 0 || SIGN_IN_HOME_RE.test(trimmed);
}

/**
 * Classifies a computer's OS label and whether machine-signed-in harnesses support
 * multiple isolated sign-in homes there.
 *
 * Authoritative `machine.platform` is always checked first (a Windows computer whose
 * name contains "wsl" stays Windows with `defaultStoreId: "file"`). Display fallbacks
 * from `osLabel`/`name` set `osKnown: false` so direct `harnesses.signIns.reauth` is
 * never offered when Sidekick did not report its platform (runtime rejects with `unknown_platform`).
 */
export function osInfoForMachine(
  machine: Pick<MachineListItem, "name" | "displayName" | "kind" | "platform" | "osLabel">,
): MachineOsInfo {
  const nameLower = `${machine.name} ${machine.displayName ?? ""}`.toLowerCase();
  const osLower = (machine.osLabel ?? "").toLowerCase();
  const platformLower = (machine.platform ?? "").trim().toLowerCase();
  const looksWsl = /\bwsl\b/.test(nameLower) || nameLower.includes("wsl") || osLower.includes("wsl");

  // 1. Authoritative platform from runtime / Sidekick facts.
  if (platformLower === "win32" || platformLower === "windows") {
    return { label: "Windows", isWindows: true, osKnown: true, supportsMultipleSignIns: false, defaultStoreId: "file" };
  }
  if (platformLower === "darwin" || platformLower === "mac" || platformLower === "macos") {
    return { label: "macOS", isWindows: false, osKnown: true, supportsMultipleSignIns: true, defaultStoreId: "default" };
  }
  if (platformLower === "linux") {
    return {
      label: looksWsl ? "WSL" : "Linux",
      isWindows: false,
      osKnown: true,
      supportsMultipleSignIns: true,
      defaultStoreId: "default",
    };
  }

  // 2. Display-only fallbacks when `platform` is absent (`osKnown: false` gates direct reauth off).
  if (looksWsl) {
    return { label: "WSL", isWindows: false, osKnown: false, supportsMultipleSignIns: true, defaultStoreId: "default" };
  }
  if (osLower.includes("win") || /(?:^|[-_\s])win(?:dows|\d+)?(?:$|[-_\s])/.test(nameLower)) {
    return { label: "Windows", isWindows: true, osKnown: false, supportsMultipleSignIns: false, defaultStoreId: "file" };
  }
  if (osLower.includes("mac") || /(?:^|[-_\s])mac(?:os|book)?(?:$|[-_\s])/.test(nameLower)) {
    return { label: "macOS", isWindows: false, osKnown: false, supportsMultipleSignIns: true, defaultStoreId: "default" };
  }
  if (
    osLower.includes("linux") ||
    osLower.includes("ubuntu") ||
    osLower.includes("debian") ||
    osLower.includes("fedora") ||
    osLower.includes("arch") ||
    /(?:^|[-_\s])(linux|ubuntu|debian|fedora)(?:$|[-_\s])/.test(nameLower)
  ) {
    return { label: "Linux", isWindows: false, osKnown: false, supportsMultipleSignIns: true, defaultStoreId: "default" };
  }
  if (machine.kind === "ssh") {
    return {
      label: machine.osLabel?.trim() || "SSH",
      isWindows: false,
      osKnown: false,
      supportsMultipleSignIns: true,
      defaultStoreId: "default",
    };
  }
  if (machine.kind === "local") {
    return {
      label: machine.osLabel?.trim() || "Linux",
      isWindows: false,
      osKnown: false,
      supportsMultipleSignIns: true,
      defaultStoreId: "default",
    };
  }
  return {
    label: machine.osLabel?.trim() || "Unknown OS",
    isWindows: false,
    osKnown: false,
    supportsMultipleSignIns: false,
    defaultStoreId: "default",
  };
}

export function signInHomeLabel(signIn: Pick<MachineSignInRecord, "home" | "storeId" | "storeKind">): string {
  const home = signIn.home?.trim();
  if (home) return `~/${home}`;
  if (signIn.storeId.startsWith("home:")) {
    const sub = signIn.storeId.slice("home:".length).trim();
    if (sub) return `~/${sub}`;
  }
  if (signIn.storeKind === "isolated-file" || signIn.storeId === "file") {
    return "Isolated store";
  }
  return "Default home";
}

export function signInPrimaryLabel(
  signIn: Pick<MachineSignInRecord, "customName" | "email" | "signedIn" | "probeStatus" | "home" | "storeId" | "storeKind">,
): string {
  const custom = signIn.customName?.trim();
  if (custom) return custom;
  const email = signIn.email?.trim();
  if (email) return email;
  if (signIn.probeStatus === "offline") return "Offline";
  if (signIn.signedIn) return signInHomeLabel(signIn);
  return "Not signed in";
}

export function offlineNextAction(
  instance: Pick<HarnessInventoryInstance, "machineName" | "online" | "connectionKind" | "damage">,
): OfflineNextAction | null {
  if (instance.connectionKind === "damaged") {
    return {
      text: `${instance.machineName} has a damaged machine record${instance.damage ? ` (${instance.damage})` : ""}. Check it in Machines or Devices.`,
      showDevicesLink: true,
    };
  }
  if (!instance.online && instance.connectionKind === "offline") {
    return {
      text: `${instance.machineName} is offline. Reconnect Sidekick on it or choose another computer.`,
      showDevicesLink: true,
    };
  }
  if (!instance.online && instance.connectionKind === "ssh") {
    return {
      text: `${instance.machineName} is reached over SSH. Verify SSH access if sessions cannot start there.`,
      showDevicesLink: false,
    };
  }
  return null;
}

const QUOTA_TONE_RANK: Record<SignInQuotaTone, number> = {
  quiet: 0,
  automatic: 1,
  alert: 2,
};

function worstQuotaTone(a: SignInQuotaTone, b: SignInQuotaTone): SignInQuotaTone {
  return QUOTA_TONE_RANK[b] > QUOTA_TONE_RANK[a] ? b : a;
}

export function formatSignInQuotaLine(
  signIn: Pick<MachineSignInRecord, "signedIn" | "probeStatus" | "limitHitsToday">,
  quota: MachineQuotaSnapshot | null,
  quotaSupported: boolean,
  now: number,
): SignInQuotaLine | null {
  if (!signIn.signedIn && signIn.probeStatus !== "offline") return null;
  const hitsLabel =
    signIn.limitHitsToday > 0
      ? `${signIn.limitHitsToday} ${signIn.limitHitsToday === 1 ? "limit hit" : "limit hits"} today`
      : null;

  const finalize = (segments: SignInQuotaSegment[]): SignInQuotaLine => {
    let tone: SignInQuotaTone = "quiet";
    for (const seg of segments) {
      tone = worstQuotaTone(tone, seg.tone);
    }
    return {
      text: segments.map((seg) => seg.text).join(""),
      tone,
      segments,
    };
  };

  if (signIn.probeStatus === "offline") {
    const segments: SignInQuotaSegment[] = [{ text: quotaNotReportedText("offline"), tone: "quiet" }];
    if (hitsLabel) segments.push({ text: " · ", tone: "quiet" }, { text: hitsLabel, tone: "quiet" });
    return finalize(segments);
  }
  if (!quotaSupported) {
    const segments: SignInQuotaSegment[] = [{ text: "Quota not available yet", tone: "quiet" }];
    if (hitsLabel) segments.push({ text: " · ", tone: "quiet" }, { text: hitsLabel, tone: "quiet" });
    return finalize(segments);
  }
  if (quota && quota.status === "ok" && quota.groups.length > 0) {
    const segments: SignInQuotaSegment[] = [];
    for (const group of quota.groups) {
      const reading = readSignInQuotaGroup(group, now);
      const bucketSegments: SignInQuotaSegment[] = [];
      if (reading.weekly) {
        bucketSegments.push({ text: reading.weekly.text, tone: reading.weekly.tone });
      }
      if (reading.fiveHour) {
        bucketSegments.push({ text: reading.fiveHour.text, tone: reading.fiveHour.tone });
      }
      if (bucketSegments.length > 0) {
        if (segments.length > 0) {
          segments.push({ text: " · ", tone: "quiet" });
        }
        segments.push({ text: `${reading.name} `, tone: "quiet" });
        bucketSegments.forEach((seg, idx) => {
          if (idx > 0) segments.push({ text: " · ", tone: "quiet" });
          segments.push(seg);
        });
      }
    }
    if (segments.length > 0) {
      if (hitsLabel) {
        segments.push({ text: " · ", tone: "quiet" }, { text: hitsLabel, tone: "automatic" });
      }
      return finalize(segments);
    }
  }
  const fallback: SignInQuotaSegment[] = [{ text: quotaNotReportedText(quota?.reason), tone: "quiet" }];
  if (hitsLabel) fallback.push({ text: " · ", tone: "quiet" }, { text: hitsLabel, tone: "automatic" });
  return finalize(fallback);
}

export function formatRecordedDate(checkedAt: number | undefined, now: number): string | null {
  if (typeof checkedAt !== "number" || !Number.isFinite(checkedAt) || checkedAt <= 0) return null;
  const recorded = new Date(checkedAt);
  const current = new Date(now);
  const sameYear = recorded.getUTCFullYear() === current.getUTCFullYear();
  return recorded.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone: "UTC",
  });
}

export function formatInstallEvidence(evidence: InstallEvidence, now: number): string {
  switch (evidence.kind) {
    case "running":
    case "probe-ok":
      return evidence.version ? `Installed · v${evidence.version}` : "Installed";
    case "probe-not-installed":
      return "Not installed";
    case "recorded-installed": {
      const date = formatRecordedDate(evidence.checkedAt, now);
      return [date ? `Recorded ${date}` : "Recorded", evidence.version ? `v${evidence.version}` : null]
        .filter(Boolean)
        .join(" · ");
    }
    case "recorded-not-installed": {
      const date = formatRecordedDate(evidence.checkedAt, now);
      return date ? `Recorded not installed · ${date}` : "Recorded not installed";
    }
    case "not-checked":
      return "Not checked";
  }
}

/**
 * Resolves install evidence in strict order of strength:
 * 1. A running session of that harness on that computer (installed & working, whatever `setup[]` says)
 * 2. A sign-in probe result (`ok` or `not_installed`)
 * 3. A hand-written `setup[]` notebook entry (shown as recorded with its date, not a live check)
 * 4. Neither -> `"not-checked"` (never treated as `"not installed"`).
 */
export function resolveInstallEvidence(params: {
  runningCount: number;
  signIns: readonly Pick<MachineSignInRecord, "probeStatus">[];
  setupEntry?: Pick<MachineListItem["setup"][number], "installed" | "checkedAt" | "version">;
  viewMachineSignedIn?: boolean;
}): InstallEvidence {
  const { runningCount, signIns, setupEntry, viewMachineSignedIn } = params;
  if (runningCount > 0) {
    return { kind: "running", ...(setupEntry?.version ? { version: setupEntry.version } : {}) };
  }
  if (signIns.some((s) => s.probeStatus === "not_installed")) {
    return { kind: "probe-not-installed" };
  }
  if (signIns.some((s) => s.probeStatus === "ok") || viewMachineSignedIn) {
    return { kind: "probe-ok", ...(setupEntry?.version ? { version: setupEntry.version } : {}) };
  }
  if (setupEntry) {
    if (setupEntry.installed) {
      return {
        kind: "recorded-installed",
        ...(typeof setupEntry.checkedAt === "number" ? { checkedAt: setupEntry.checkedAt } : {}),
        ...(setupEntry.version ? { version: setupEntry.version } : {}),
      };
    }
    return {
      kind: "recorded-not-installed",
      ...(typeof setupEntry.checkedAt === "number" ? { checkedAt: setupEntry.checkedAt } : {}),
    };
  }
  return { kind: "not-checked" };
}

export function runningSessionsForMachine(params: {
  harnessId: string;
  machine: Pick<MachineListItem, "name" | "nodeId" | "kind">;
  coders?: readonly HarnessCoderOverviewRow[];
  view?: HarnessPoolView;
}): { runningCount: number; firstSessionKey?: string } {
  const { harnessId, machine, coders = [], view } = params;
  const targetLower = harnessId.toLowerCase();
  const machineLower = machine.name.toLowerCase();
  const isMachineHarness = view?.transportMode === "machine-signed-in";

  const machineCoders = coders.filter(
    (c) => c.harnessId.toLowerCase() === targetLower && (c.machine ?? "local").toLowerCase() === machineLower,
  );
  const coderRunning = machineCoders.reduce(
    (sum, c) => sum + (c.runningSessions.length > 0 ? c.runningSessions.length : c.runningCount ?? 0),
    0,
  );
  const firstCoderKey = machineCoders
    .flatMap((c) => c.runningSessions)
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0]?.sessionKey;

  const activeViewSessions = (view?.sessions ?? []).filter((s) => {
    if (!(s.liveTurn || (s.state === "running" && !s.halted))) return false;
    if (s.machine) {
      if (machine.nodeId && s.machine.nodeId === machine.nodeId) return true;
      return s.machine.name.toLowerCase() === machineLower;
    }
    return !isMachineHarness && machine.kind === "local";
  });

  const matchingViewMachines = isMachineHarness
    ? (view?.machines ?? []).filter(
        (vm) =>
          (machine.nodeId && vm.nodeId === machine.nodeId) ||
          computerName(vm).toLowerCase() === machineLower,
      )
    : [];
  const viewMachineRunning = matchingViewMachines.reduce((sum, vm) => sum + (vm.activeSessions || 0), 0);

  return {
    runningCount: Math.max(coderRunning, activeViewSessions.length, viewMachineRunning),
    firstSessionKey: firstCoderKey ?? activeViewSessions[0]?.sessionKey,
  };
}

export function harnessInstallEvidenceOnMachine(params: {
  harnessId: string;
  machine: MachineListItem | undefined;
  signIns: readonly MachineSignInRecord[];
  coders?: readonly HarnessCoderOverviewRow[];
  view?: HarnessPoolView;
}): InstallEvidence {
  const { harnessId, machine, signIns, coders, view } = params;
  if (!machine) return { kind: "not-checked" };
  const targetLower = harnessId.toLowerCase();
  const machineLower = machine.name.toLowerCase();
  const matchingSignIns = signIns.filter(
    (s) =>
      s.harness.toLowerCase() === targetLower &&
      (s.machine.toLowerCase() === machineLower || Boolean(machine.nodeId && s.nodeId === machine.nodeId)),
  );
  const setupEntry = machine.setup.find(
    (item) => item.kind === "harness" && item.name.toLowerCase() === targetLower,
  );
  const { runningCount } = runningSessionsForMachine({ harnessId, machine, coders, view });
  return resolveInstallEvidence({ runningCount, signIns: matchingSignIns, setupEntry });
}

/**
 * Install gating for Set up direct sign-in: follows the same order of strength
 * (running session > sign-in probe > recorded `setup[]` entry > Not checked).
 * A missing `setup[]` entry is never treated as not installed; an explicit
 * `not_installed` probe (or a recorded `installed: false` entry without a live
 * running session or `ok` probe) still blocks.
 */
export function isHarnessInstalledOnMachine(
  harnessId: string,
  machine: MachineListItem | undefined,
  signIns: readonly MachineSignInRecord[],
  coders?: readonly HarnessCoderOverviewRow[],
  view?: HarnessPoolView,
): boolean {
  if (!machine) return false;
  const evidence = harnessInstallEvidenceOnMachine({ harnessId, machine, signIns, coders, view });
  return evidence.kind !== "probe-not-installed" && evidence.kind !== "recorded-not-installed";
}

/**
 * Mirrors runtime `startHarnessMachineSignInReauth` acceptance rules for a single
 * sign-in row so per-row "Sign in again" never fires an RPC the gateway rejects.
 */
export function canReauthSignInRow(
  instance: Pick<
    HarnessInventoryInstance,
    "machineName" | "machineKind" | "online" | "osKnown" | "isWindows" | "installed" | "installEvidence"
  >,
  signIn: Pick<MachineSignInRecord, "storeId" | "probeStatus" | "reauthAllowed" | "agentIds">,
): ReauthEligibility {
  if (!instance.online) {
    return { allowed: false, reason: `${instance.machineName} is offline. Reconnect Sidekick first.` };
  }
  if (instance.machineKind !== "sidekick") {
    return { allowed: false, reason: "Interactive sign-in is only supported on paired Sidekick computers." };
  }
  if (!instance.osKnown) {
    return { allowed: false, reason: `${instance.machineName} did not report its operating system.` };
  }
  const storeLower = signIn.storeId.trim().toLowerCase();
  if (storeLower === "desktop" || signIn.reauthAllowed === false) {
    return { allowed: false, reason: "Interactive sign-in is disabled for this store." };
  }
  if (
    signIn.probeStatus === "not_installed" ||
    instance.installEvidence.kind === "probe-not-installed" ||
    !instance.installed
  ) {
    return { allowed: false, reason: `CLI is not installed on ${instance.machineName}. Use Set up first.` };
  }
  if (storeLower.startsWith("home:")) {
    if (instance.isWindows) {
      return { allowed: false, reason: "Extra sign-in homes are not supported on native Windows." };
    }
    if (!Array.isArray(signIn.agentIds) || signIn.agentIds.length === 0) {
      return {
        allowed: false,
        reason: "No agent uses this sign-in home yet. Use Set up to configure it with the assistant.",
      };
    }
  }
  return { allowed: true };
}

function compareInstances(a: HarnessInventoryInstance, b: HarnessInventoryInstance): number {
  if (a.online !== b.online) return a.online ? -1 : 1;
  if (a.runningCount !== b.runningCount) return b.runningCount - a.runningCount;
  return a.machineName.localeCompare(b.machineName);
}

/**
 * Builds the per-computer instance rows for one harness, keeping installed software,
 * sign-ins and running sessions strictly separate.
 */
export function instancesForHarness(params: {
  harnessId: string;
  transportMode: HarnessTransportMode;
  machines: readonly MachineListItem[];
  machinesSupported: boolean;
  signIns: readonly MachineSignInRecord[];
  coders: readonly HarnessCoderOverviewRow[];
  view?: HarnessPoolView;
}): HarnessInventoryInstance[] {
  const { harnessId, transportMode, machines, machinesSupported, signIns, coders, view } = params;
  const targetHarness = harnessId.toLowerCase();
  const isMachineHarness = transportMode === "machine-signed-in";
  const codersForHarness = coders.filter((c) => c.harnessId.toLowerCase() === targetHarness);
  const harnessSignIns = signIns.filter((s) => s.harness.toLowerCase() === targetHarness);

  // Fallback when `machines.list` is unsupported on an older runtime:
  // surface Antigravity's paired computers from `view.machines` so nothing disappears.
  if (!machinesSupported) {
    if (!isMachineHarness || !view?.machines || view.machines.length === 0) {
      return [];
    }
    const { shown, folded } = splitSignedInComputers(view.machines);
    const out: HarnessInventoryInstance[] = [];
    for (const computer of [...shown, ...folded]) {
      const m = computer.machine;
      const name = computerName(m);
      const os = osInfoForMachine({ name, displayName: m.displayName, kind: "sidekick" });
      const activeSessions =
        m.activeSessions + computer.homes.reduce((sum, h) => sum + h.activeSessions, 0);
      const staleSessions =
        m.staleSessions + computer.homes.reduce((sum, h) => sum + h.staleSessions, 0);
      const matchingSignIns = harnessSignIns.filter(
        (s) => s.nodeId === m.nodeId || s.machine.toLowerCase() === name.toLowerCase(),
      );
      const installEvidence = resolveInstallEvidence({
        runningCount: activeSessions,
        signIns: matchingSignIns,
        viewMachineSignedIn: m.extensionStatus !== "extension_not_installed" && m.signedIn,
      });
      out.push({
        machineName: name,
        nodeId: m.nodeId,
        machineKind: "sidekick",
        osLabel: os.label,
        isWindows: os.isWindows,
        osKnown: os.osKnown,
        supportsMultipleSignIns: os.supportsMultipleSignIns,
        defaultStoreId: os.defaultStoreId,
        online: m.online,
        connectionKind: m.online ? "online" : "offline",
        installed:
          m.extensionStatus !== "extension_not_installed" &&
          installEvidence.kind !== "probe-not-installed" &&
          installEvidence.kind !== "recorded-not-installed",
        installEvidence,
        extensionNotInstalled: m.extensionStatus === "extension_not_installed",
        missingExtensionHint: m.missingExtensionHint,
        runningCount: activeSessions,
        staleSessions,
        signIns: matchingSignIns,
      });
    }
    return out.sort(compareInstances);
  }

  const out: HarnessInventoryInstance[] = [];
  const matchedSignInIds = new Set<string>();

  for (const machine of machines) {
    const machineLower = machine.name.toLowerCase();
    const setupEntry = machine.setup.find(
      (item) => item.kind === "harness" && item.name.toLowerCase() === targetHarness,
    );
    const machineSignIns = harnessSignIns.filter(
      (s) =>
        s.machine.toLowerCase() === machineLower ||
        Boolean(machine.nodeId && s.nodeId === machine.nodeId),
    );
    for (const s of machineSignIns) matchedSignInIds.add(s.id);

    const machineCoders = codersForHarness.filter(
      (c) => (c.machine ?? "local").toLowerCase() === machineLower,
    );

    const matchingViewMachines = isMachineHarness
      ? (view?.machines ?? []).filter(
          (vm) =>
            (machine.nodeId && vm.nodeId === machine.nodeId) ||
            computerName(vm).toLowerCase() === machineLower,
        )
      : [];

    const { runningCount, firstSessionKey } = runningSessionsForMachine({
      harnessId,
      machine,
      coders: codersForHarness,
      view,
    });

    if (
      !setupEntry &&
      machineSignIns.length === 0 &&
      machineCoders.length === 0 &&
      matchingViewMachines.length === 0 &&
      runningCount === 0
    ) {
      continue;
    }

    const os = osInfoForMachine(machine);
    const connectionKind = machineConnectionKind(machine);
    const viewStale = matchingViewMachines.reduce((sum, vm) => sum + (vm.staleSessions || 0), 0);
    const extMissing = matchingViewMachines.find((vm) => vm.extensionStatus === "extension_not_installed");

    const installEvidence = resolveInstallEvidence({
      runningCount,
      signIns: machineSignIns,
      setupEntry,
      viewMachineSignedIn: matchingViewMachines.some(
        (vm) => vm.extensionStatus !== "extension_not_installed" && vm.signedIn,
      ),
    });
    const installed =
      !extMissing &&
      installEvidence.kind !== "probe-not-installed" &&
      installEvidence.kind !== "recorded-not-installed";

    out.push({
      machineName: machine.name,
      nodeId: machine.nodeId,
      machineKind: machine.kind,
      osLabel: os.label,
      isWindows: os.isWindows,
      osKnown: os.osKnown,
      supportsMultipleSignIns: os.supportsMultipleSignIns,
      defaultStoreId: os.defaultStoreId,
      online: machine.online,
      connectionKind,
      damage: machine.damage,
      installed,
      installEvidence,
      version: setupEntry?.version,
      extensionNotInstalled: Boolean(extMissing),
      missingExtensionHint: extMissing?.missingExtensionHint,
      runningCount,
      staleSessions: viewStale,
      firstRunningSessionKey: firstSessionKey,
      signIns: machineSignIns,
    });
  }

  // Never drop an orphan sign-in whose computer wasn't returned in `machines.list`.
  const orphansByMachine = new Map<string, MachineSignInRecord[]>();
  for (const signIn of harnessSignIns) {
    if (matchedSignInIds.has(signIn.id)) continue;
    const list = orphansByMachine.get(signIn.machine) ?? [];
    list.push(signIn);
    orphansByMachine.set(signIn.machine, list);
  }
  for (const [machineName, orphanSignIns] of orphansByMachine) {
    const first = orphanSignIns[0];
    const os = osInfoForMachine({ name: machineName, kind: "sidekick" });
    const online = orphanSignIns.some((s) => s.probeStatus !== "offline");
    const installEvidence = resolveInstallEvidence({ runningCount: 0, signIns: orphanSignIns });
    out.push({
      machineName,
      nodeId: first?.nodeId,
      machineKind: "sidekick",
      osLabel: os.label,
      isWindows: os.isWindows,
      osKnown: os.osKnown,
      supportsMultipleSignIns: os.supportsMultipleSignIns,
      defaultStoreId: os.defaultStoreId,
      online,
      connectionKind: online ? "online" : "offline",
      installed:
        installEvidence.kind !== "probe-not-installed" &&
        installEvidence.kind !== "recorded-not-installed",
      installEvidence,
      runningCount: 0,
      staleSessions: 0,
      signIns: orphanSignIns,
    });
  }

  return out.sort(compareInstances);
}

/**
 * True when `harnesses.signIns.reauth` can run interactive sign-in directly today:
 * only for machine-signed-in harnesses on an online Sidekick computer with an
 * authoritatively reported OS (`osKnown`) where the CLI is already installed, targeting
 * the computer's existing default/file store (not a brand-new extra home, which the
 * runtime refuses with `invalid_store`).
 */
export function canDirectReauthInDialog(params: {
  target: HarnessSetupTarget;
  machine: MachineListItem | undefined;
  os: MachineOsInfo;
  signInMode: "default" | "extra-home";
  alreadyInstalled: boolean;
}): boolean {
  const { target, machine, os, signInMode, alreadyInstalled } = params;
  if (!target.isMachineSignIn) return false;
  if (!machine || machine.kind !== "sidekick" || !machine.online) return false;
  if (!alreadyInstalled || !os.osKnown) return false;
  if (os.isWindows) return true; // Windows single isolated store ("file")
  return signInMode === "default";
}

export function buildAssistedSetupPrompt(params: {
  harnessId: string;
  harnessLabel: string;
  isMachineSignIn: boolean;
  machine?: MachineListItem;
  os?: MachineOsInfo;
  alreadyInstalled: boolean;
  signInMode: "default" | "extra-home";
  homeName: string;
}): string {
  const { harnessId, harnessLabel, isMachineSignIn, machine, os, alreadyInstalled, signInMode, homeName } = params;
  const computerClause = machine
    ? `on computer "${machine.name}" (${os?.label ?? machine.osLabel ?? machine.kind}${machine.online ? ", online" : ", currently offline"})`
    : "on a computer";

  if (isMachineSignIn) {
    if (os?.supportsMultipleSignIns && signInMode === "extra-home") {
      const trimmedHome = homeName.trim();
      const homeClause = trimmedHome
        ? `using isolated sign-in home "~/${trimmedHome}"`
        : "using a new isolated sign-in home";
      return [
        `Help me set up another ${harnessLabel} (${harnessId}) sign-in ${computerClause} ${homeClause}.`,
        alreadyInstalled
          ? `${harnessLabel} is already installed there.`
          : `Check whether ${harnessLabel} needs to be installed first.`,
        "Walk me through the sign-in and then help me assign it to an account pool in Accounts & Pools — do not create a new agent for it.",
      ].join(" ");
    }
    return [
      `Help me set up ${harnessLabel} (${harnessId}) ${computerClause}.`,
      alreadyInstalled
        ? `${harnessLabel} is already installed there; help me verify or reconnect its isolated sign-in store.`
        : `Check and install ${harnessLabel} there, then guide me through signing in.`,
      "After sign-in finishes, point me to choose its account pool in Accounts & Pools rather than creating extra agents.",
    ].join(" ");
  }

  return [
    `Help me set up ${harnessLabel} (${harnessId}) ${computerClause} using harness_setup.`,
    alreadyInstalled
      ? `Verify the existing installation and confirm it is ready to use its fallback pool in Accounts & Pools.`
      : `Install and verify ${harnessLabel} so it runs through Arc's endpoint using my account pool (no separate login on that computer needed).`,
    "Do not create extra agents.",
  ].join(" ");
}
