import type { GatewayClient } from "../gateway/client";
import { getOrchestrationEventStream } from "../gateway/orchestrationEvents";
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
  // Subscribe to the polled orchestration event stream for `skills.updated`
  // so freshly-installed pack skills (dropped into ~/.openclaw/skills/
  // during a forge commit) surface in the UI without a manual reload.
  // `skills.updated` fires whenever the plugin's refreshSkillIndex runs.
  // Also refresh on agents.updated because agent creation installs pack
  // skills as a side effect.
  private orchestrationUnsub: (() => void) | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;

  override start(gateway: GatewayClient): void {
    super.start(gateway);
    this.orchestrationUnsub?.();
    this.orchestrationUnsub = getOrchestrationEventStream(gateway).subscribe((event) => {
      if (event.type === "skills.updated" || event.type === "agents.updated") {
        this.debouncedRefresh();
      }
    });
  }

  override stop(): void {
    this.orchestrationUnsub?.();
    this.orchestrationUnsub = null;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    super.stop();
  }

  private debouncedRefresh(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh();
    }, 300);
  }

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
    // WebSocket event subscriptions -- none for skills; rely on the
    // orchestration poll above for refresh triggers.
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
