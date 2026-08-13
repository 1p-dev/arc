import fs from "node:fs";
import path from "node:path";
import {
  bindChatSessionIdentity,
  type BindChatSessionIdentityResult,
  type EnsureBoundChatSessionIdentityResult,
  type TransitionChatSessionIdentityResult,
} from "../chat-catalog/store.js";
import {
  createSessionTranscriptHeader,
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
  SessionStore,
} from "../config/sessions.js";

const MAX_TRANSCRIPT_HEADER_BYTES = 64 * 1024;

export type SessionGenerationIdentity = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  storePath: string;
  sessionFile?: string;
  easySessionVersion?: number;
  transcriptPath: string;
};

export function resolveSessionGenerationIdentity(params: {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  storePath: string;
  sessionFile?: string;
  easySessionVersion?: number;
}): SessionGenerationIdentity {
  const transcriptPath = resolveSessionFilePath(
    params.sessionId,
    params.sessionFile ? { sessionFile: params.sessionFile } : undefined,
    resolveSessionFilePathOptions({
      storePath: params.storePath,
      agentId: params.agentId,
    }),
  );
  return { ...params, transcriptPath };
}

function normalizedPathForComparison(value: string): string {
  const resolved = path.normalize(path.resolve(value));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function verifyRuntimeIdentity(
  identity: SessionGenerationIdentity,
): { ok: true } | { ok: false; error: string } {
  let current: ReturnType<(typeof SessionStore)["get"]>;
  try {
    current = SessionStore.get(identity.storePath, identity.sessionKey);
  } catch (error) {
    return {
      ok: false,
      error: `chat session generation could not be verified: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  const currentSessionId = current?.sessionId?.trim();
  if (currentSessionId !== identity.sessionId) {
    return {
      ok: false,
      error: `chat session generation changed from ${identity.sessionId} to ${
        currentSessionId || "missing"
      }`,
    };
  }

  let currentTranscriptPath: string;
  try {
    currentTranscriptPath = resolveSessionFilePath(
      identity.sessionId,
      current?.sessionFile ? { sessionFile: current.sessionFile } : undefined,
      resolveSessionFilePathOptions({
        storePath: identity.storePath,
        agentId: identity.agentId,
      }),
    );
  } catch (error) {
    return {
      ok: false,
      error: `chat session transcript identity could not be verified: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (
    normalizedPathForComparison(currentTranscriptPath) !==
    normalizedPathForComparison(identity.transcriptPath)
  ) {
    return {
      ok: false,
      error: "chat session transcript identity changed before persistence",
    };
  }
  return { ok: true };
}

/**
 * Verify an existing generation without creating a transcript or changing the
 * catalogue. The second runtime read closes the transcript-read race window.
 */
export function verifySessionGenerationIdentity(
  identity: SessionGenerationIdentity,
): { ok: true } | { ok: false; error: string } {
  const before = verifyRuntimeIdentity(identity);
  if (!before.ok) {
    return before;
  }
  const transcript = verifySessionTranscriptIdentity(identity);
  if (!transcript.ok) {
    return transcript;
  }
  return verifyRuntimeIdentity(identity);
}

export function verifySessionTranscriptIdentity(params: {
  transcriptPath: string;
  sessionId: string;
}): { ok: true } | { ok: false; error: string } {
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(params.transcriptPath, "r");
    const buffer = Buffer.alloc(MAX_TRANSCRIPT_HEADER_BYTES);
    const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    const text = buffer.toString("utf8", 0, bytesRead);
    const newline = text.indexOf("\n");
    const firstLine = text.slice(0, newline >= 0 ? newline : text.length).trim();
    if (!firstLine) {
      return { ok: false, error: "chat session transcript header is empty" };
    }
    const header = JSON.parse(firstLine) as Record<string, unknown>;
    if (header.type !== "session" || typeof header.id !== "string" || !header.id.trim()) {
      return { ok: false, error: "chat session transcript header is invalid" };
    }
    if (header.id.trim() !== params.sessionId) {
      return {
        ok: false,
        error: `chat session transcript generation changed from ${params.sessionId} to ${header.id.trim()}`,
      };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: `chat session transcript could not be verified: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  } finally {
    if (descriptor !== undefined) {
      fs.closeSync(descriptor);
    }
  }
}

export function ensureSessionTranscriptIdentityFile(
  identity: SessionGenerationIdentity,
): { ok: true; created: boolean } | { ok: false; error: string } {
  let created = false;
  try {
    const existingSize = fs.existsSync(identity.transcriptPath)
      ? fs.statSync(identity.transcriptPath).size
      : 0;
    if (existingSize === 0) {
      fs.mkdirSync(path.dirname(identity.transcriptPath), { recursive: true });
      const header = createSessionTranscriptHeader({
        sessionId: identity.sessionId,
        easySessionVersion: identity.easySessionVersion,
      });
      fs.writeFileSync(identity.transcriptPath, `${JSON.stringify(header)}\n`, {
        encoding: "utf-8",
        mode: 0o600,
      });
      created = true;
    }
  } catch (error) {
    return {
      ok: false,
      error: `chat session transcript could not be created: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  const verified = verifySessionTranscriptIdentity(identity);
  return verified.ok ? { ok: true, created } : verified;
}

function removeCreatedTranscriptBestEffort(identity: SessionGenerationIdentity): void {
  try {
    const verified = verifySessionTranscriptIdentity(identity);
    if (verified.ok) {
      fs.rmSync(identity.transcriptPath);
    }
  } catch {
    // A failed stale-writer cleanup must not hide the identity conflict.
  }
}

export function ensureAndBindSessionGeneration(
  identity: SessionGenerationIdentity,
  options: {
    requireCatalogueRow?: boolean;
    bindCatalogueIdentity?: (
      identity: SessionGenerationIdentity,
    ) =>
      | BindChatSessionIdentityResult
      | EnsureBoundChatSessionIdentityResult
      | TransitionChatSessionIdentityResult;
  } = {},
):
  | {
      ok: true;
      binding:
        | BindChatSessionIdentityResult
        | EnsureBoundChatSessionIdentityResult
        | TransitionChatSessionIdentityResult;
    }
  | { ok: false; error: string } {
  const before = verifyRuntimeIdentity(identity);
  if (!before.ok) {
    return before;
  }

  const ensured = ensureSessionTranscriptIdentityFile(identity);
  if (!ensured.ok) {
    return ensured;
  }

  const after = verifyRuntimeIdentity(identity);
  if (!after.ok) {
    if (ensured.created) {
      removeCreatedTranscriptBestEffort(identity);
    }
    return after;
  }

  let binding:
    | BindChatSessionIdentityResult
    | EnsureBoundChatSessionIdentityResult
    | TransitionChatSessionIdentityResult;
  try {
    binding = (options.bindCatalogueIdentity ?? bindChatSessionIdentity)(identity);
  } catch (error) {
    if (ensured.created) {
      removeCreatedTranscriptBestEffort(identity);
    }
    return {
      ok: false,
      error: `chat catalogue identity could not be bound: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (binding === "conflict" || (binding === "missing" && options.requireCatalogueRow)) {
    if (ensured.created) {
      removeCreatedTranscriptBestEffort(identity);
    }
    return {
      ok: false,
      error:
        binding === "missing"
          ? `chat catalogue row disappeared before binding ${identity.sessionId}`
          : `chat catalogue generation conflicts with ${identity.sessionId}`,
    };
  }
  return { ok: true, binding };
}
