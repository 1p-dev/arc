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
  /** Providers whose connection the skill needs (connect them on the Providers page); absent from older runtimes. */
  providers?: string[];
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
  /** Directory the skill was loaded from. Present in skills.status payload. */
  baseDir?: string;
  /** Absolute path to the skill's SKILL.md. Present in skills.status payload. */
  filePath?: string;
  /** Set when the effective body is owned by the active project. */
  projectId?: string;
  /** Project library that owns the effective body. */
  library?: "skills" | "skill-data";
}

export interface SkillsState {
  skills: SkillEntry[];
  /** Default-agent workspace dir; passed to skills.files so per-agent skills resolve. */
  workspaceDir: string;
}

// ---------------------------------------------------------------------------
// Categorisation
// ---------------------------------------------------------------------------

export type SkillCategory = "system" | "custom";

/**
 * Map a skill to an operator-facing category. Two buckets on the global page:
 *
 *   Custom  -- operator-authored skills, identified by *where they live*: the
 *              `~/.1p/custom-skills` dir, the personal/project agent-skills
 *              dirs, and per-agent workspace skills.
 *   System  -- everything else. Player One reserves the managed dir
 *              (`~/.1p/skills`) for "system and plugin-bundled skills" and
 *              operators are forbidden from installing there, so anything in the
 *              managed / plugin-extra / player-one-bundled dirs is platform. This
 *              deliberately classifies *stale* platform skills too -- e.g. a
 *              deprecated `agent-core` left behind in the managed dir after the
 *              agent-core -> nano-* migration is still System, not Custom.
 *
 * Source values are set in player-one/src/agents/skills/workspace.ts. Per-agent
 * skills are managed on the agent page, so there is no separate Agent bucket.
 */
/**
 * Nano skills (`nano-*`) are prompt-based system skills: force-loaded
 * server-side via prompt-config, never installed or toggled by operators. They
 * are hidden from every operator-facing skill list (global catalogue + per-agent
 * skills list). Mirrors the plugin's own `isNano` (`name.startsWith("nano-")`).
 * The Prompt Inspector still shows them -- it reads the resolved prompt-config
 * directly, not the skill lists.
 */
export function isNanoSkill(skill: Pick<SkillEntry, "name">): boolean {
  return skill.name.startsWith("nano-");
}

export function skillCategory(skill: SkillEntry): SkillCategory {
  const baseDir = skill.baseDir ?? "";
  const src = skill.source ?? "";
  // Operator-authored locations -> Custom (checked first so a custom override
  // of a platform-named skill still reads as Custom).
  if (/[\\/]custom-skills[\\/]/.test(baseDir)) return "custom";
  if (src.includes("personal") || src.includes("project")) return "custom";
  if (src.includes("workspace")) return "custom";
  // Platform-reserved dirs: managed, plugin-extra, player-one-bundled.
  return "system";
}

// ---------------------------------------------------------------------------
// Response shapes from Player One runtime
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
  // so freshly-installed pack skills (dropped into ~/.1p/skills/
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
      // Hide nano-* system skills from the global catalogue (see isNanoSkill).
      skills: (payload.skills ?? []).filter((s) => !isNanoSkill(s)),
      workspaceDir: payload.workspaceDir ?? "",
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
