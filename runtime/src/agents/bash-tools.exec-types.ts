import type { AgentProtectedPathPolicy } from "../infra/agent-protected-path.js";
import type { ExecAsk, ExecHost, ExecSecurity } from "../infra/exec-approvals.js";
import type { SafeBinProfileFixture } from "../infra/exec-safe-bin-policy.js";
import type { NodeOutputConfig } from "./bash-tools.exec-node-output.js";
import type { BashSandboxConfig } from "./bash-tools.shared.js";
import type { ConfirmRequiredPayload } from "./exec-confirm/result.js";
import type { OperatorDeviceTurn } from "./tools/policy/operator-devices.js";

export type ExecToolDefaults = {
  host?: ExecHost;
  security?: ExecSecurity;
  ask?: ExecAsk;
  node?: string;
  /** Whether an explicit host="node" is allowed whatever `host` is (tools.exec.nodeHost, default "allow"). */
  nodeHost?: "allow" | "deny";
  /** Shown, retained and wire output limits for host=node (tools.exec.nodeOutput). */
  nodeOutput?: NodeOutputConfig;
  pathPrepend?: string[];
  safeBins?: string[];
  strictInlineEval?: boolean;
  safeBinTrustedDirs?: string[];
  safeBinProfiles?: Record<string, SafeBinProfileFixture>;
  agentId?: string;
  backgroundMs?: number;
  timeoutSec?: number;
  approvalRunningNoticeMs?: number;
  sandbox?: BashSandboxConfig;
  elevated?: ExecElevatedDefaults;
  allowBackground?: boolean;
  scopeKey?: string;
  sessionKey?: string;
  /** The run this tool serves; a confirmation token is bound to it (`exec-confirm/tokens.ts`). */
  runId?: string;
  messageProvider?: string;
  currentChannelId?: string;
  currentThreadTs?: string;
  accountId?: string;
  /**
   * The run's owner verdict (`senderIsOwner`): the turn's sender is the
   * operator. An approval card for this run may then go into the chat the turn
   * came from, with buttons (infra/exec-approval-chat.ts).
   */
  senderIsOwner?: boolean;
  notifyOnExit?: boolean;
  notifyOnExitEmptySuccess?: boolean;
  cwd?: string;
  /**
   * Somebody can answer an approval prompt for this run. True only for a live
   * chat turn (`auto-reply/reply/get-reply-run.ts`); every other entry point --
   * a scheduled run, a spawned subagent, a job worker, an agent-RPC / CLI /
   * HTTP turn, a voice call, the session-memory hook -- leaves it absent,
   * because a card raised for one of those expires at 120 s with the command
   * dropped unrun. Absent therefore means unattended: a new entry point is
   * unattended until it says otherwise, which is the safe direction.
   */
  attended?: boolean;
  /**
   * Who this run is, for the one question of whether `host: "node"` may reach
   * the operator's paired computer (`tools/policy/operator-devices.ts`). Absent,
   * it is read from this object's own session, agent and channel, with no
   * owner verdict, so a construction site that says nothing is judged strictly.
   */
  operatorDeviceTurn?: OperatorDeviceTurn;
  /**
   * The run's protected-path policy, the one its file tools use. The
   * repository-rules line names a rule file only if this admits reading it
   * (`repo-rules/`); absent, the line is not given.
   */
  protectedPathPolicy?: AgentProtectedPathPolicy;
};

export type ExecElevatedDefaults = {
  enabled: boolean;
  allowed: boolean;
  defaultLevel: "on" | "off" | "ask" | "full";
};

export type ExecToolDetails =
  | {
      status: "running";
      sessionId: string;
      pid?: number;
      startedAt: number;
      cwd?: string;
      tail?: string;
    }
  | {
      status: "completed" | "failed";
      exitCode: number | null;
      durationMs: number;
      aggregated: string;
      cwd?: string;
      /** Set when the run is also a process-registry session the agent can page. */
      sessionId?: string;
      /** Name of the session's project workspace when `cwd` is inside it (#615). */
      workspace?: string;
      /** Where `outputFile` saved stdout, and how many bytes it holds (#883). */
      outputFile?: { path: string; bytes: number };
    }
  | ({
      status: "approval-pending";
      approvalId: string;
      approvalSlug: string;
      expiresAtMs: number;
      host: ExecHost;
      command: string;
      cwd?: string;
      nodeId?: string;
      warningText?: string;
      /** The question is in the turn's own chat with buttons: nothing else is sent there. */
      presentedInChat?: true;
    } & ExecApprovalPendingFacts)
  | {
      status: "approval-unavailable";
      reason: "initiating-platform-disabled" | "initiating-platform-unsupported" | "no-approval-route";
      channelLabel?: string;
      sentApproverDms?: boolean;
      host: ExecHost;
      command: string;
      cwd?: string;
      nodeId?: string;
      warningText?: string;
    }
  /** A confirm-class command that did not run: its facts and the agent's one-time token (`exec-confirm/result.ts`). */
  | ConfirmRequiredPayload
  /** A plain direct write to a permission file that did not run until confirmed once (`agents/confirm/`). */
  | {
      status: "confirm-required";
      class: "permission-file-write";
      classLabel: string;
      command: string;
      cwd: string;
      label: string;
      target: string;
      confirm: { token: string; expiresAtMs: number; expiresInSeconds: number; how: string };
    };

/**
 * What the approval asks, as the card asks it (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 5), for the prompt a run's own chat gets:
 * the programs not allowed yet, a recursive forced delete and what it would
 * remove, and whether an Always would be kept.
 */
export type ExecApprovalPendingFacts = {
  agentId?: string;
  programs?: string[];
  recursiveForceDelete?: boolean;
  deleteTargets?: string[];
  alwaysAllowPersists?: boolean;
  security?: string;
};
