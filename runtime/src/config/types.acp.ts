import type { AcpSessionUpdateTag } from "../acp/runtime/types.js";

export type AcpDispatchConfig = {
  /** Master switch for ACP turn dispatch in the reply pipeline. */
  enabled?: boolean;
};

export type AcpStreamConfig = {
  /** Coalescer idle flush window in milliseconds for ACP streamed text. */
  coalesceIdleMs?: number;
  /** Maximum text size per streamed chunk. */
  maxChunkChars?: number;
  /** Suppresses repeated ACP status/tool projection lines within a turn. */
  repeatSuppression?: boolean;
  /** Live streams chunks or waits for terminal event before delivery. */
  deliveryMode?: "live" | "final_only";
  /** Separator inserted before visible text when hidden tool events occurred. */
  hiddenBoundarySeparator?: "none" | "space" | "newline" | "paragraph";
  /** Maximum assistant output characters forwarded per turn. */
  maxOutputChars?: number;
  /** Maximum visible characters for projected session/update lines. */
  maxSessionUpdateChars?: number;
  /**
   * Per-sessionUpdate visibility overrides.
   * Keys not listed here fall back to Player One defaults.
   */
  tagVisibility?: Partial<Record<AcpSessionUpdateTag, boolean>>;
};

export type AcpRuntimeConfig = {
  /** Idle runtime TTL in minutes for ACP session workers. */
  ttlMinutes?: number;
  /**
   * Idle timeout in minutes before a per-session harness adapter process (e.g. Antigravity, Codex) is ended while
   * keeping the session resumable. Defaults to 20; set 0 to disable.
   */
  processIdleMinutes?: number;
  /**
   * Idle timeout in seconds before a per-session harness adapter process with a machine seat configured is ended after
   * a turn finishes with no open wait, keeping the session resumable. Harnesses without a seat use
   * `processIdleMinutes`. Defaults to 30; set 0 to disable everywhere.
   */
  doneProcessIdleSeconds?: number;
  /** Optional operator install/setup command shown by `/acp install` and `/acp doctor`. */
  installCommand?: string;
};

export type AcpConfig = {
  /** Global ACP runtime gate. */
  enabled?: boolean;
  dispatch?: AcpDispatchConfig;
  /** The ACP backend id: `arc`, Arc's own ACP client, the only one; an older `acpx` is read as `arc`. */
  backend?: string;
  defaultAgent?: string;
  allowedAgents?: string[];
  maxConcurrentSessions?: number;
  stream?: AcpStreamConfig;
  runtime?: AcpRuntimeConfig;
  /**
   * Accepted and unread. A build of 22 Nov 2026 kept here, by harness id, the Vault item a harness signed in with on its
   * own (GitHub Copilot CLI, Gemini CLI). Those harnesses now run only through Arc's endpoint, on an account of their
   * list (lane O), so nothing reads it; it stays in the schema because a test instance's stored config still holds it,
   * and a key the schema refuses would stop that config loading.
   */
  logins?: Record<string, string>;
};
