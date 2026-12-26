import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import { chatOperatorCopiesRelativeDir } from "../../agents/sandbox/chat-uploads.js";
import { createGatewaySessionInputDeliveryService } from "../../agents/session-input/gateway.js";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import {
  closeChatCatalogDbForTests,
  recordExternalUserActivity,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { prepareWorkspaceAttachmentInput } from "../../media-understanding/workspace-attachment-preprocessor.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import {
  appendAttachmentManifestToText,
  type ChatAttachmentManifestRef,
  extractAttachmentManifestFromText,
} from "../../sessions/chat-attachment-manifest-codec.js";
import type { VerifiedInboundFileReadGrant } from "../../sessions/inbound-read-grants.js";
import { clearGatewayComposerQueueService, setGatewayComposerQueueService } from "../composer-queue-runtime.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import { ensureSessionInputTarget } from "../session-input-target.js";
import { enqueueComposerQueueMessage } from "./chat-queue.js";

/**
 * Queued voice notes and pre-update queued rows for a sandboxed ("jailed") agent:
 * real workspace DB, real jail status, real `placeJailedChatWebUploads`, real
 * `enqueueComposerQueueMessage`, real `session_input_queue`, and real
 * `prepareWorkspaceAttachmentInput` path verification (only audio probe and
 * transcription are stubbed for voice notes; images run completely real).
 */

const JAILED = "visitors";
const JAILED_CHAT = `agent:${JAILED}:main`;

let env: ReturnType<typeof createA2aTestEnvironment>;
let root: string;
let workspaceDir: string;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService> | undefined;

function browserClient() {
  return {
    connId: "conn-browser",
    connect: {
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
      client: { id: "player-one-control-ui", mode: "webchat" },
    },
  };
}

function writeWorkspaceFile(relative: string, bytes: Buffer | string): string {
  const full = path.join(workspaceDir, ...relative.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, bytes);
  return full;
}

function makeRef(
  relative: string,
  mimeType: string,
  bytes: Buffer,
  extra: Partial<ChatAttachmentManifestRef> = {},
): ChatAttachmentManifestRef {
  return {
    workspaceId: `ws-${JAILED}`,
    path: relative,
    fileName: path.posix.basename(relative),
    mimeType,
    size: bytes.length,
    ...extra,
  };
}

beforeEach(async () => {
  env = createA2aTestEnvironment("jailed-voice-note-");
  root = fs.realpathSync(env.directory);
  workspaceDir = path.join(root, "workspaces", JAILED);
  fs.mkdirSync(workspaceDir, { recursive: true });
  env.writeAgentsConfig([
    { id: "main", default: true },
    { id: JAILED, workspace: workspaceDir, sandbox: { mode: "all", scope: "agent", workspaceAccess: "rw" } },
  ]);
  invalidateAgentLocalResourcePrincipalCache();
  expect(loadA2aInstanceIdentity().ok).toBe(true);
  setSessionsDbPathForTests(path.join(root, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(root, "catalog.db"));
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, ?, 0, ?, ?)`,
    )
    .run(`ws-${JAILED}`, `ws-${JAILED}`, JAILED, workspaceDir, "2026-12-24T00:00:00.000Z", "2026-12-24T00:00:00.000Z");
  getOrchestrationDb()
    .prepare("UPDATE workspaces SET agentId = ?, kind = 'agent' WHERE id = ?")
    .run(JAILED, `ws-${JAILED}`);
  await recordExternalUserActivity({ sessionKey: JAILED_CHAT, agentId: JAILED });
  await ensureSessionInputTarget({ sessionKey: JAILED_CHAT });
});

afterEach(() => {
  clearGatewayComposerQueueService();
  service?.stop();
  service = undefined;
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  invalidateAgentLocalResourcePrincipalCache();
  env.dispose();
});

describe("queued voice notes and pre-update rows for a sandboxed agent", () => {
  it("places a web-chat queued voice note sent in both text and attachments once and transcribes it once", async () => {
    const audioBytes = Buffer.from("fake-webm-audio-bytes");
    const rel = "attachments/2026/dec/24/voice.webm";
    writeWorkspaceFile(rel, audioBytes);
    const ref = makeRef(rel, "audio/webm", audioBytes, { origin: "voice-recorder" });

    const transcribeAudio = vi.fn(async () => ({ text: "Please check the booking." }));
    const dispatched: SubagentRunParams[] = [];
    const store = createSessionInputQueueStore(getPlayerOneDb());
    service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn(async (runParams: SubagentRunParams) => {
        dispatched.push(runParams);
        return { runId: runParams.idempotencyKey ?? "run-1" };
      }),
      // Keep real workspace access and jailed-folder verification; stub only audio probe & transcription.
      prepareAttachments: async (input) =>
        await prepareWorkspaceAttachmentInput({
          ...input,
          dependencies: {
            probeAudio: async () => ({ durationMs: 4_000 }),
            transcribeAudio,
          },
        }),
    });
    setGatewayComposerQueueService(service);

    const enqueued = await enqueueComposerQueueMessage({
      sessionKey: JAILED_CHAT,
      idempotencyKey: "voice-jailed-1",
      text: appendAttachmentManifestToText("", [ref]),
      attachments: [ref],
      client: browserClient() as never,
    });
    expect(enqueued.ok).toBe(true);
    if (!enqueued.ok) {
      return;
    }

    const expectedDir = chatOperatorCopiesRelativeDir(JAILED_CHAT);
    expect(expectedDir).toBeTruthy();

    const row = store.get(enqueued.item.deliveryId);
    expect(row?.payload.input.kind).toBe("user");
    if (row?.payload.input.kind === "user") {
      expect(row.payload.input.attachments).toHaveLength(1);
      expect(row.payload.input.attachments?.[0]?.path.startsWith(`${expectedDir}/`)).toBe(true);
      const manifestRefs = extractAttachmentManifestFromText(row.payload.input.text).attachments;
      expect(manifestRefs).toHaveLength(1);
      expect(manifestRefs[0]?.path).toBe(row.payload.input.attachments?.[0]?.path);
    }

    service.start();
    await service.drainNow();
    await service.waitForIdle();

    expect(transcribeAudio).toHaveBeenCalledTimes(1);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.message).toContain("Please check the booking.");
    expect(dispatched[0]?.message.match(/Please check the booking\./g)).toHaveLength(1);
  });

  it("drains a pre-update jailed voice note whose queued row still names attachments/... and transcribes it once", async () => {
    const audioBytes = Buffer.from("pre-update-voice-bytes");
    const unplacedRel = "attachments/2026/dec/24/pre-update.webm";
    writeWorkspaceFile(unplacedRel, audioBytes);
    const unplacedRef = makeRef(unplacedRel, "audio/webm", audioBytes, { origin: "voice-recorder" });

    const expectedDir = chatOperatorCopiesRelativeDir(JAILED_CHAT)!;
    const placedRel = `${expectedDir}/pre-update.webm`;
    writeWorkspaceFile(placedRel, audioBytes);
    const placedRef = makeRef(placedRel, "audio/webm", audioBytes, { origin: "voice-recorder" });

    const transcribeAudio = vi.fn(async () => ({ text: "Call me back at three." }));
    const dispatched: SubagentRunParams[] = [];
    const store = createSessionInputQueueStore(getPlayerOneDb());
    service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn(async (runParams: SubagentRunParams) => {
        dispatched.push(runParams);
        return { runId: runParams.idempotencyKey ?? "run-pre-voice" };
      }),
      prepareAttachments: async (input) =>
        await prepareWorkspaceAttachmentInput({
          ...input,
          dependencies: {
            probeAudio: async () => ({ durationMs: 3_000 }),
            transcribeAudio,
          },
        }),
    });

    // Simulate a row persisted before the update: text has the placed copy, attachments has both copies.
    store.enqueue({
      sessionKey: JAILED_CHAT,
      idempotencyKey: "pre-update-voice-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: appendAttachmentManifestToText("", [placedRef]),
        attachments: [placedRef, unplacedRef],
      },
    });

    service.start();
    await service.drainNow();
    await service.waitForIdle();

    expect(transcribeAudio).toHaveBeenCalledTimes(1);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.message).toContain("Call me back at three.");
  });

  it("drains a pre-update jailed Inbox picture under attachments/... into the chat folder and runs the turn", async () => {
    const pngBytes = Buffer.from("fake-png-image-bytes");
    const rel = "attachments/2026/dec/24/shot.png";
    writeWorkspaceFile(rel, pngBytes);
    const ref = makeRef(rel, "image/png", pngBytes);

    const calls: Array<{ runParams: SubagentRunParams; grants?: readonly VerifiedInboundFileReadGrant[] }> = [];
    const store = createSessionInputQueueStore(getPlayerOneDb());
    service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn(async (runParams: SubagentRunParams, ...rest: unknown[]) => {
        calls.push({
          runParams,
          grants: rest[7] as readonly VerifiedInboundFileReadGrant[] | undefined,
        });
        return { runId: runParams.idempotencyKey ?? "run-pre-pic" };
      }),
    });

    store.enqueue({
      sessionKey: JAILED_CHAT,
      idempotencyKey: "pre-update-pic-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: appendAttachmentManifestToText("Check this shot", [ref]),
        attachments: [ref],
      },
    });

    service.start();
    await service.drainNow();
    await service.waitForIdle();

    const expectedDir = chatOperatorCopiesRelativeDir(JAILED_CHAT)!;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.runParams.message).toContain("Check this shot");
    expect(calls[0]?.runParams.attachments).toHaveLength(1);
    expect(calls[0]?.runParams.attachments?.[0]?.mimeType).toBe("image/png");
    const manifestRefs = extractAttachmentManifestFromText(calls[0].runParams.message).attachments;
    expect(manifestRefs).toHaveLength(1);
    expect(manifestRefs[0]?.path.startsWith(`${expectedDir}/`)).toBe(true);
    expect(calls[0]?.grants).toHaveLength(1);
    expect(calls[0]?.grants?.[0]?.relativePath).toBe(manifestRefs[0]?.path);
  });

  it("still runs a pre-update queued turn with the person's own words and passes the missing-file notice via extraSystemPrompt", async () => {
    const missingRef: ChatAttachmentManifestRef = {
      workspaceId: `ws-${JAILED}`,
      path: "attachments/2026/dec/24/missing-shot.png",
      fileName: "missing-shot.png",
      mimeType: "image/png",
      size: 128,
    };

    const dispatched: SubagentRunParams[] = [];
    const store = createSessionInputQueueStore(getPlayerOneDb());
    service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn(async (runParams: SubagentRunParams) => {
        dispatched.push(runParams);
        return { runId: runParams.idempotencyKey ?? "run-pre-missing" };
      }),
    });

    const originalText = appendAttachmentManifestToText("Please review this screenshot", [missingRef]);
    store.enqueue({
      sessionKey: JAILED_CHAT,
      idempotencyKey: "pre-update-missing-pic-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: originalText,
        attachments: [missingRef],
      },
    });

    service.start();
    await service.drainNow();
    await service.waitForIdle();

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.message).toBe(originalText);
    expect(dispatched[0]?.extraSystemPrompt).toBe('The attached file "missing-shot.png" is no longer there.');
  });

  it("says only that a pre-update picture could not be passed on when the agent may not use it", async () => {
    const unauthorizedRef: ChatAttachmentManifestRef = {
      workspaceId: "ws-other-agent",
      path: "attachments/2026/dec/24/private-shot.png",
      fileName: "private-shot.png",
      mimeType: "image/png",
      size: 128,
    };

    const dispatched: SubagentRunParams[] = [];
    const store = createSessionInputQueueStore(getPlayerOneDb());
    service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn(async (runParams: SubagentRunParams) => {
        dispatched.push(runParams);
        return { runId: runParams.idempotencyKey ?? "run-pre-unauth" };
      }),
    });

    const originalText = appendAttachmentManifestToText("Please check this", [unauthorizedRef]);
    store.enqueue({
      sessionKey: JAILED_CHAT,
      idempotencyKey: "pre-update-unauth-pic-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: originalText,
        attachments: [unauthorizedRef],
      },
    });

    service.start();
    await service.drainNow();
    await service.waitForIdle();

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.message).toBe(originalText);
    expect(dispatched[0]?.extraSystemPrompt).toBe('The attached file "private-shot.png" could not be passed on.');
    expect(dispatched[0]?.extraSystemPrompt).not.toContain("no longer there");
    expect(dispatched[0]?.extraSystemPrompt).not.toContain("ws-other-agent");
  });

  it("rewrites only verified placed attachments in text and never copies unverified text-only entries into the jailed folder", async () => {
    const audioBytes = Buffer.from("verified-voice-bytes");
    const voiceRel = "attachments/2026/dec/24/verified.webm";
    writeWorkspaceFile(voiceRel, audioBytes);
    const voiceRef = makeRef(voiceRel, "audio/webm", audioBytes, { origin: "voice-recorder" });

    const extraBytes = Buffer.from("unverified-extra-bytes");
    const extraRel = "attachments/2026/dec/24/unverified-extra.pdf";
    writeWorkspaceFile(extraRel, extraBytes);
    const extraRef = makeRef(extraRel, "application/pdf", extraBytes);

    const transcribeAudio = vi.fn(async () => ({ text: "Verified recording words." }));
    const dispatched: SubagentRunParams[] = [];
    const store = createSessionInputQueueStore(getPlayerOneDb());
    service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn(async (runParams: SubagentRunParams) => {
        dispatched.push(runParams);
        return { runId: runParams.idempotencyKey ?? "run-selective-rewrite" };
      }),
      prepareAttachments: async (input) =>
        await prepareWorkspaceAttachmentInput({
          ...input,
          dependencies: {
            probeAudio: async () => ({ durationMs: 2_000 }),
            transcribeAudio,
          },
        }),
    });

    store.enqueue({
      sessionKey: JAILED_CHAT,
      idempotencyKey: "pre-update-selective-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: appendAttachmentManifestToText("", [voiceRef, extraRef]),
        attachments: [voiceRef],
      },
    });

    service.start();
    await service.drainNow();
    await service.waitForIdle();

    const expectedDir = chatOperatorCopiesRelativeDir(JAILED_CHAT)!;
    const placedDirAbs = path.join(workspaceDir, ...expectedDir.split("/"));
    const copiedFiles = fs.existsSync(placedDirAbs) ? fs.readdirSync(placedDirAbs) : [];
    expect(copiedFiles.some((name) => name.includes("verified"))).toBe(true);
    expect(copiedFiles.some((name) => name.includes("unverified-extra"))).toBe(false);

    expect(dispatched).toHaveLength(1);
    const manifestRefs = extractAttachmentManifestFromText(dispatched[0].message).attachments;
    expect(manifestRefs.find((ref) => ref.fileName === "verified.webm")?.path.startsWith(`${expectedDir}/`)).toBe(true);
    expect(manifestRefs.find((ref) => ref.fileName === "unverified-extra.pdf")?.path).toBe(extraRel);
  });
});
