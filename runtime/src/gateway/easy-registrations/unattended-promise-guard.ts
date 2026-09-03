import type { EasyPluginApi } from "../../plugins/types.js";

type MessageContentPart = {
  type?: string;
  text?: string;
  [key: string]: unknown;
};

type TranscriptMessage = {
  role?: string;
  content?: string | MessageContentPart[];
  provenance?: { kind?: string };
  [key: string]: unknown;
};

type BackgroundEvidence = {
  acceptedAt: number;
  action: "start" | "send";
};

const EVIDENCE_KEY = "__easyUnattendedPromiseEvidence";
const EVIDENCE_MAX_AGE_MS = 6 * 60 * 60_000;

export const UNBACKED_BACKGROUND_CORRECTION =
  "I have not started a background task or worker, so this work will stop after this response. I need to start and verify one before you can leave it unattended.";

const FUTURE_WORK =
  /\bI(?:['’]ll| will| am going to|['’]m going to)\s+(?!not\b|never\b|need\b|have to\b)(?:keep(?:\s+on)?|continue|carry on|go on|work|finish|handle|proceed|be working)\b/iu;
const UNATTENDED_CUE =
  /\b(?:in the background|background|unattended|while you(?:['’]re| are) away|after you (?:leave|go)|without (?:you|supervision)|on my own|walk away|no need to (?:stay|wait|watch|monitor|supervise))\b/iu;
const START_CLAIM = /\b(?:I(?:['’]ve| have)\s+|I\s+)(?:started|launched|created|set up|kicked off)\b/iu;
const BACKGROUND_MECHANISM =
  /\b(?:background\s+)?(?:task|job|worker|process|run|coding harness|codex harness|harness)\b/iu;
const REPORTED_SPEECH =
  /\b(?:said|says|wrote|quoted|claimed|admitted|promised)\b[^.!?\n]{0,80}[`"'‘’“”]\s*I(?:['’]ll| will|['’]ve| have)\b/iu;

function evidence(): Map<string, BackgroundEvidence> {
  const globals = globalThis as Record<string, unknown>;
  const existing = globals[EVIDENCE_KEY];
  if (existing instanceof Map) {
    return existing as Map<string, BackgroundEvidence>;
  }
  const created = new Map<string, BackgroundEvidence>();
  globals[EVIDENCE_KEY] = created;
  return created;
}

function hasCurrentEvidence(sessionKey: string): boolean {
  const entry = evidence().get(sessionKey);
  if (!entry) {
    return false;
  }
  if (Date.now() - entry.acceptedAt <= EVIDENCE_MAX_AGE_MS) {
    return true;
  }
  evidence().delete(sessionKey);
  return false;
}

function resultStatus(value: unknown, depth = 0): string | undefined {
  if (depth > 4 || !value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.status === "string") {
    return record.status;
  }

  const detailsStatus = resultStatus(record.details, depth + 1);
  if (detailsStatus) {
    return detailsStatus;
  }

  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (!part || typeof part !== "object") {
        continue;
      }
      const text = (part as Record<string, unknown>).text;
      if (typeof text !== "string") {
        continue;
      }
      try {
        const parsedStatus = resultStatus(JSON.parse(text), depth + 1);
        if (parsedStatus) {
          return parsedStatus;
        }
      } catch {
        // Non-JSON tool output cannot prove durable acceptance.
      }
    }
  }
  return undefined;
}

function isAcceptedBackgroundTurn(event: Record<string, unknown>): event is Record<string, unknown> & {
  params: Record<string, unknown>;
} {
  if (typeof event.error === "string") {
    return false;
  }
  if (event.toolName === "job_create") {
    return resultStatus(event.result) === "accepted";
  }
  if (event.toolName !== "teammate") {
    return false;
  }
  const params = event.params;
  if (!params || typeof params !== "object") {
    return false;
  }
  const action = (params as Record<string, unknown>).action;
  if (action !== "start" && action !== "send") {
    return false;
  }
  return resultStatus(event.result) === "accepted";
}

export function containsUnattendedWorkClaim(sentence: string): boolean {
  const trimmed = sentence.trim();
  if (!trimmed || trimmed.startsWith(">") || trimmed.startsWith("```")) {
    return false;
  }
  if (REPORTED_SPEECH.test(trimmed)) {
    return false;
  }
  return (
    (FUTURE_WORK.test(trimmed) && UNATTENDED_CUE.test(trimmed)) ||
    (START_CLAIM.test(trimmed) && BACKGROUND_MECHANISM.test(trimmed))
  );
}

function rewriteText(
  text: string,
  correctionAlreadyUsed: boolean,
): {
  text: string;
  corrected: boolean;
} {
  let corrected = correctionAlreadyUsed;
  let changed = false;
  const parts = text.split(/(\n+|(?<=[.!?])\s+)/u);
  const rewritten = parts.map((part) => {
    if (!containsUnattendedWorkClaim(part)) {
      return part;
    }
    changed = true;
    if (corrected) {
      return "";
    }
    corrected = true;
    return UNBACKED_BACKGROUND_CORRECTION;
  });
  return { text: changed ? rewritten.join("").trim() : text, corrected };
}

function rewriteMessage(message: TranscriptMessage): TranscriptMessage | undefined {
  if (typeof message.content === "string") {
    const rewritten = rewriteText(message.content, false);
    return rewritten.corrected ? { ...message, content: rewritten.text } : undefined;
  }
  if (!Array.isArray(message.content)) {
    return undefined;
  }

  let corrected = false;
  let changed = false;
  const content = message.content.map((part) => {
    if (part?.type !== "text" || typeof part.text !== "string") {
      return part;
    }
    const rewritten = rewriteText(part.text, corrected);
    if (rewritten.text === part.text) {
      return part;
    }
    corrected = rewritten.corrected;
    changed = true;
    return { ...part, text: rewritten.text };
  });
  return changed ? { ...message, content } : undefined;
}

export function resetUnattendedPromiseGuardForTests(): void {
  evidence().clear();
}

export function installUnattendedPromiseGuard(api: EasyPluginApi): void {
  api.on("after_tool_call", (event: any, ctx: any) => {
    const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey || !isAcceptedBackgroundTurn(event ?? {})) {
      return;
    }
    evidence().set(sessionKey, {
      acceptedAt: Date.now(),
      action: event.toolName === "job_create" ? "start" : (event.params.action as "start" | "send"),
    });
  });

  api.on("before_message_write", (event: any, ctx: any) => {
    const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) {
      return;
    }
    const message = event?.message as TranscriptMessage | undefined;
    if (!message) {
      return;
    }

    if (message.role === "user") {
      if (message.provenance?.kind !== "internal_system") {
        evidence().delete(sessionKey);
      }
      return;
    }
    if (message.role !== "assistant" || hasCurrentEvidence(sessionKey)) {
      return;
    }

    const rewritten = rewriteMessage(message);
    if (!rewritten) {
      return;
    }
    api.logger.warn(`unattended-promise-guard: corrected unbacked background claim for ${sessionKey}`);
    // The local TranscriptMessage mirror is narrower than the hook's
    // AgentMessage; the rewrite only touches content on the message it was
    // handed, so the shape is the runner's own coming back.
    return { message: rewritten } as never;
  });
}
