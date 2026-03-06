import type { GatewayClient } from "../gateway/client";
import { ResourceMonitor } from "./resource-monitor";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SkillRequirements {
  bins: string[];
  env: string[];
  config: string[];
  os: string[];
}

export interface SkillInstallSpec {
  id: string;
  kind: "brew" | "node" | "go" | "uv" | "download";
  label: string;
  bins: string[];
}

export interface SkillEntry {
  name: string;
  description: string;
  source: string;
  bundled: boolean;
  skillKey: string;
  primaryEnv?: string;
  emoji?: string;
  homepage?: string;
  always: boolean;
  disabled: boolean;
  blockedByAllowlist: boolean;
  eligible: boolean;
  requirements: SkillRequirements;
  missing: SkillRequirements;
  install: SkillInstallSpec[];
}

export interface SkillsState {
  skills: SkillEntry[];
}

// ---------------------------------------------------------------------------
// Response shapes from OpenClaw gateway
// ---------------------------------------------------------------------------

interface SkillsStatusPayload {
  workspaceDir: string;
  managedSkillsDir: string;
  skills: SkillEntry[];
}

// ---------------------------------------------------------------------------
// SkillsMonitor
// ---------------------------------------------------------------------------

export class SkillsMonitor extends ResourceMonitor<SkillsState> {
  protected async fetchData(gw: GatewayClient): Promise<SkillsState> {
    const res = await gw.request("skills.status", {});
    if (!res.ok || !res.payload) {
      throw new Error(res.error?.message ?? "skills.status failed");
    }

    const payload = res.payload as SkillsStatusPayload;
    return {
      skills: payload.skills ?? [],
    };
  }

  protected eventNames(): string[] {
    // No real-time events for skills; refresh on demand
    return [];
  }

  protected applyEvent(
    _current: SkillsState | null,
    _event: string,
    _payload: unknown,
  ): SkillsState | null {
    return null;
  }
}
