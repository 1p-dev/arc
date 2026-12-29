import fs from "node:fs/promises";
import path from "node:path";
import { loadConfig, writeConfigFile, type PlayerOneConfig } from "../config/config.js";

export const MAX_PHONE_ARM_DURATION_MS = 24 * 60 * 60 * 1000;
const STATE_REL_PATH = ["plugins", "phone-control", "armed.json"] as const;

export type PhoneControlArmGroup = "camera" | "screen" | "writes" | "all";

export type PhoneControlArmState = {
  version: 1 | 2;
  armedAtMs: number;
  expiresAtMs: number | null;
  group?: PhoneControlArmGroup;
  armedCommands: string[];
  addedToAllow: string[];
  removedFromDeny: string[];
};

export type PhoneControlPublicStatus = {
  armed: true;
  group?: PhoneControlArmGroup;
  armedAtMs: number;
  expiresAtMs: number | null;
  armedCommands: string[];
};

function uniqSorted(values: string[]): string[] {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))].toSorted();
}

export function resolvePhoneControlStatePath(stateDir: string): string {
  return path.join(stateDir, ...STATE_REL_PATH);
}

export async function readPhoneControlArmState(stateDir: string): Promise<PhoneControlArmState | null> {
  const statePath = resolvePhoneControlStatePath(stateDir);
  try {
    const raw = await fs.readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.version !== 1 && parsed.version !== 2) {
      return null;
    }
    if (typeof parsed.armedAtMs !== "number" || !Number.isFinite(parsed.armedAtMs)) {
      return null;
    }
    if (
      !(parsed.expiresAtMs === null || (typeof parsed.expiresAtMs === "number" && Number.isFinite(parsed.expiresAtMs)))
    ) {
      return null;
    }
    if (
      !Array.isArray(parsed.removedFromDeny) ||
      !parsed.removedFromDeny.every((v: unknown) => typeof v === "string")
    ) {
      return null;
    }
    if (parsed.version === 1) {
      const removedFromDeny = uniqSorted(parsed.removedFromDeny);
      return {
        version: 1,
        armedAtMs: parsed.armedAtMs,
        expiresAtMs: parsed.expiresAtMs,
        armedCommands: removedFromDeny,
        addedToAllow: [],
        removedFromDeny,
      };
    }
    const group = typeof parsed.group === "string" ? parsed.group : "";
    if (group !== "camera" && group !== "screen" && group !== "writes" && group !== "all") {
      return null;
    }
    if (!Array.isArray(parsed.armedCommands) || !parsed.armedCommands.every((v: unknown) => typeof v === "string")) {
      return null;
    }
    if (!Array.isArray(parsed.addedToAllow) || !parsed.addedToAllow.every((v: unknown) => typeof v === "string")) {
      return null;
    }
    return {
      version: 2,
      armedAtMs: parsed.armedAtMs,
      expiresAtMs: parsed.expiresAtMs,
      group,
      armedCommands: uniqSorted(parsed.armedCommands),
      addedToAllow: uniqSorted(parsed.addedToAllow),
      removedFromDeny: uniqSorted(parsed.removedFromDeny),
    };
  } catch {
    return null;
  }
}

export async function readPhoneControlPublicStatus(
  stateDir: string,
  now = Date.now(),
): Promise<PhoneControlPublicStatus | undefined> {
  const state = await readPhoneControlArmState(stateDir);
  if (!state) {
    return undefined;
  }
  const effectiveExpiry =
    state.expiresAtMs == null
      ? state.armedAtMs + MAX_PHONE_ARM_DURATION_MS
      : Math.min(state.expiresAtMs, state.armedAtMs + MAX_PHONE_ARM_DURATION_MS);
  if (now >= effectiveExpiry) {
    return undefined;
  }
  const armedCommands = uniqSorted(
    state.armedCommands.length > 0 ? state.armedCommands : [...state.addedToAllow, ...state.removedFromDeny],
  );
  return {
    armed: true,
    ...(state.group ? { group: state.group } : {}),
    armedAtMs: state.armedAtMs,
    expiresAtMs: effectiveExpiry,
    armedCommands,
  };
}

export async function disarmPhoneControlState(
  stateDir: string,
  deps?: { loadCfg?: () => PlayerOneConfig; writeCfg?: (cfg: PlayerOneConfig) => Promise<void> },
): Promise<{ changed: boolean; removed: string[]; restored: string[] }> {
  const statePath = resolvePhoneControlStatePath(stateDir);
  const state = await readPhoneControlArmState(stateDir);
  if (!state) {
    return { changed: false, removed: [], restored: [] };
  }
  const cfg = (deps?.loadCfg ?? loadConfig)();
  const allow = new Set(uniqSorted([...(cfg.gateway?.nodes?.allowCommands ?? [])]));
  const deny = new Set(uniqSorted([...(cfg.gateway?.nodes?.denyCommands ?? [])]));
  const removed: string[] = [];
  const restored: string[] = [];

  for (const cmd of state.addedToAllow) {
    if (allow.delete(cmd)) {
      removed.push(cmd);
    }
  }
  for (const cmd of state.removedFromDeny) {
    if (!deny.has(cmd)) {
      deny.add(cmd);
      restored.push(cmd);
    }
  }

  if (removed.length > 0 || restored.length > 0) {
    const nextCfg: PlayerOneConfig = {
      ...cfg,
      gateway: {
        ...cfg.gateway,
        nodes: {
          ...cfg.gateway?.nodes,
          allowCommands: uniqSorted([...allow]),
          denyCommands: uniqSorted([...deny]),
        },
      },
    };
    if (deps?.writeCfg) {
      await deps.writeCfg(nextCfg);
    } else {
      await writeConfigFile(nextCfg, { writerLabel: "infra/phone-control.disarm" });
    }
  }
  await fs.unlink(statePath).catch(() => undefined);
  return {
    changed: removed.length > 0 || restored.length > 0,
    removed: uniqSorted(removed),
    restored: uniqSorted(restored),
  };
}
