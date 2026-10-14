/**
 * The vault field end to end through the gateway (lane vault-field), on the
 * pattern of `e2e.gateway.test.ts`: the boot install as production wires it
 * (`installUiCardsAtBoot`: the canon validator, the process's
 * ticket store, `ttlForAgent`, the hardened `saveUserPromptVaultCredential`
 * and the vault runtime, here on a temp directory), the real capture route
 * (`jobsHttpHandler`), the real `agent` door and the real session manager
 * writing the user row.
 *
 *   ui_show (a FormFlow with one VaultField) -> waiting, no ticket in the result
 *   ui.cards.get as the owner -> the field's ticket
 *   PUT /__jobs__/vault/capture/<ticket>?persist=1 -> staged, nothing in the vault
 *   a press through the agent door carrying the ticket id -> promoted, the text
 *     carries the native reference, the row on disk never holds the secret or the ticket
 *   the same ticket again -> refused (the answered card dropped it)
 *
 * The one thing stubbed is the model run, which appends the user turn exactly
 * as the run does. The value is an obvious placeholder.
 */

import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";

const session = vi.hoisted(() => ({ storePath: "", transcriptPath: "", sessionId: "session-e2e-vault-field" }));
const run = vi.hoisted(() => ({ dispatched: [] as Array<Record<string, unknown>> }));

vi.mock("../gateway/session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../gateway/session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: session.storePath,
      entry: { sessionId: session.sessionId, sessionFile: session.transcriptPath },
      canonicalKey: rawKey,
    }),
  };
});

vi.mock("../commands/agent.js", async () => {
  const { installSessionTranscriptSeqTracker } = await import("../sessions/transcript-seq.js");
  const { guardSessionManager } = await import("../agents/session-tool-result-guard-wrapper.js");
  const persistTurn = async (opts: Record<string, unknown>) => {
    run.dispatched.push(opts);
    const manager = SessionManager.open(session.transcriptPath);
    installSessionTranscriptSeqTracker(manager);
    const guarded = guardSessionManager(manager, {
      agentId: "main",
      sessionKey: opts.sessionKey as string,
      clientMessageId: opts.clientMessageId as string | undefined,
      uiResponse: opts.uiResponse as never,
      inputProvenance: opts.inputProvenance as never,
    });
    guarded.appendMessage({
      role: "user",
      content: [{ type: "text", text: opts.message as string }],
      timestamp: Date.now(),
    } as never);
    return { runId: "run-e2e" };
  };
  return { agentCommand: persistTurn, agentCommandFromIngress: persistTurn };
});

const { agentHandlers } = await import("../gateway/server-methods/agent.js");
const { jobsHttpHandler } = await import("../gateway/player-one-http/handler.js");
const { installUiCardsAtBoot } = await import("./boot.js");
const { uiCardsHandlers } = await import("./index.js");
type UiCardsRuntime = import("./index.js").UiCardsRuntime;
const { createA2aTestEnvironment } = await import("../a2a/a2a.test-helpers.js");
const { GATEWAY_CLIENT_NAMES } = await import("../gateway/protocol/client-info.js");
const { StaticVaultKeyProvider } = await import("../vault/key-provider.js");
const { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } =
  await import("../vault/runtime.js");
const { userPromptVaultSourceId } = await import("../vault/user-prompt-vault.js");
const { getCardVaultTickets } = await import("./vault-tickets.js");

const SESSION = "agent:main:main";
const OPERATOR = {
  connect: { role: "operator", scopes: ["operator.admin"], client: { id: GATEWAY_CLIENT_NAMES.WEBCHAT_UI } },
};
const TOKEN = "vault-field-e2e-token"; // secret-scan-ok: test fixture
const SECRET = "not-a-real-secret-e2e-0000"; // secret-scan-ok: placeholder, never a credential
const OPERATOR_VAULT = {
  principalType: "operator",
  principalId: "operator-ui",
  consumer: "vault-capture",
  purpose: "store user-supplied secret material",
  operator: true,
} as const;

let env: ReturnType<typeof createA2aTestEnvironment>;
let runtime: UiCardsRuntime;
let fixtureDir = "";

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

async function press(idempotencyKey: string, uiResponse: Record<string, unknown>) {
  const respond = vi.fn();
  await agentHandlers.agent({
    params: { idempotencyKey, sessionKey: SESSION, message: "typed text the server replaces", uiResponse } as never,
    respond: respond as never,
    req: { type: "req", id: idempotencyKey, method: "agent" },
    client: OPERATOR as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  await vi.waitFor(() => {
    expect(respond).toHaveBeenCalled();
  });
  return respond;
}

type ReadCard = import("./types.js").CardRecord & {
  vaultTickets?: Array<{ name: string; ticketId: string; ticket: string }>;
};

async function getCard(uiId: string): Promise<ReadCard | null> {
  const respond = vi.fn();
  await uiCardsHandlers["ui.cards.get"]({
    params: { uiId, sessionKey: SESSION },
    respond: respond as never,
    req: { type: "req", id: "get", method: "ui.cards.get" },
    client: OPERATOR as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  return (respond.mock.calls[0]?.[1] as { card: ReadCard | null } | undefined)?.card ?? null;
}

/** The capture route as the browser calls it: a bearer, an octet stream, the ticket in the path. */
async function putCapture(ticket: string, value: string, query = "") {
  const body = Buffer.from(value, "utf8");
  const req = Readable.from([body]) as unknown as IncomingMessage;
  req.method = "PUT";
  req.url = `/__jobs__/vault/capture/${encodeURIComponent(ticket)}${query}`;
  req.headers = {
    host: "tenant.test",
    authorization: `Bearer ${TOKEN}`,
    "content-type": "application/octet-stream",
    "content-length": String(body.length),
  };
  (req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: "127.0.0.1" };
  const res = {
    statusCode: 0,
    headers: {} as Record<string, unknown>,
    body: Buffer.alloc(0) as Buffer,
    setHeader(name: string, v: unknown) {
      this.headers[name] = v;
      return this;
    },
    writeHead(code: number, headers?: Record<string, unknown>) {
      this.statusCode = code;
      Object.assign(this.headers, headers ?? {});
      return this;
    },
    end(chunk?: string | Buffer) {
      this.body = chunk === undefined ? Buffer.alloc(0) : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      return this;
    },
  };
  await expect(jobsHttpHandler(req, res as unknown as ServerResponse)).resolves.toBe(true);
  return {
    status: res.statusCode,
    text: res.body.toString("utf8"),
    json: JSON.parse(res.body.toString("utf8") || "{}") as Record<string, unknown>,
  };
}

beforeEach(() => {
  run.dispatched = [];
  vi.stubEnv("PLAYER_ONE_GATEWAY_TOKEN", TOKEN);
  env = createA2aTestEnvironment("ui-cards-vault-e2e-");
  env.writeAgentsConfig([{ id: "main", default: true }]);
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-ui-cards-vault-e2e-"));
  session.storePath = path.join(fixtureDir, "sessions.json");
  session.transcriptPath = path.join(fixtureDir, `${session.sessionId}.jsonl`);
  fs.writeFileSync(
    session.transcriptPath,
    `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: session.sessionId, timestamp: new Date(0).toISOString(), cwd: fixtureDir })}\n`,
  );
  setVaultRuntimeOptionsForTests({
    dbPath: path.join(env.directory, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-v1",
      keys: { "test-v1": Buffer.alloc(32, 5) },
      protection: "memory",
    }),
  });
  runtime = installUiCardsAtBoot();
});

afterEach(() => {
  runtime.dispose();
  getCardVaultTickets().dropWhere({ sessionKey: SESSION });
  closeVaultRuntimeForTests();
  env.dispose();
  fs.rmSync(fixtureDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("a vault field, end to end, through the gateway", () => {
  it("stages through the capture route, promotes inside the answer, and keeps the secret out of the transcript", async () => {
    // 1. ui_show with a form adapted from the fields recipe: one secret field.
    const uiShow = runtime.tools.uiShow({ sessionKey: SESSION, agentId: "main", messageChannel: "webchat" });
    const toolText =
      (
        await uiShow.execute("call-1", {
          title: "Connect Stripe",
          finalActions: ["submit"],
          components: [
            {
              id: "root",
              component: "FormFlow",
              action: { event: { name: "submit" } },
              children: ["key"],
              title: "Connect Stripe",
              allowSkip: false,
            },
            {
              id: "key",
              component: "VaultField",
              label: "Secret key",
              persist: { name: "stripe-live", kind: "api-key", default: true },
              value: { path: "/__vault/stripe_key" },
            },
          ],
        })
      ).content[0]?.text ?? "{}";
    const shown = JSON.parse(toolText) as { uiId: string; status: string; final: string[]; error?: string };
    expect(shown.error, toolText).toBeUndefined();
    expect(shown.status).toBe("waiting");
    const uiId = shown.uiId;

    // 2. The owner's read carries the ticket; the tool result never does.
    const card = await getCard(uiId);
    const grant = card?.vaultTickets?.[0];
    expect(grant?.name).toBe("stripe_key");
    expect(toolText).not.toContain(grant!.ticketId);

    // 3. The browser stages the value through the capture route: nothing in the vault yet.
    const staged = await putCapture(grant!.ticket, SECRET, "?persist=1");
    expect(staged.status).toBe(200);
    expect(staged.json).toEqual({
      staged: { ticketId: grant!.ticketId, name: "stripe_key", expiresAt: expect.any(Number) },
    });
    expect(staged.text).not.toContain(SECRET);
    const service = await getVaultService();
    expect(
      await service.findImportedItem(
        OPERATOR_VAULT,
        userPromptVaultSourceId("stripe-live", card?.projectId ?? undefined),
      ),
    ).toBeUndefined();

    // A ticket the runtime never minted is refused by the same route.
    const forged = await putCapture(`card:${grant!.ticketId}.${"A".repeat(43)}`, SECRET);
    expect(forged).toMatchObject({ status: 400, json: { error: "ticket_invalid" } });

    // 4. The press through the agent door carries only the field's path and the ticket id.
    const first = await press("press-1", {
      uiId,
      round: 1,
      revision: 1,
      action: "submit",
      values: { "__vault/stripe_key": grant!.ticketId },
    });
    expect(first).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ runId: "press-1" }),
      undefined,
      expect.anything(),
    );
    const item = await service.findImportedItem(
      OPERATOR_VAULT,
      userPromptVaultSourceId("stripe-live", card?.projectId ?? undefined),
    );
    expect(item).toBeTruthy();
    const dispatched = run.dispatched[0] as { message: string; parseInlineDirectives?: boolean };
    expect(dispatched.message).toContain(
      `__vault/stripe_key: {"source":"vault","provider":"player-one","id":"${item!.id}"}`,
    );
    expect(dispatched.parseInlineDirectives).toBe(false);

    // The row on disk: the reference, never the secret, never the ticket.
    const transcript = fs.readFileSync(session.transcriptPath, "utf8");
    expect(transcript).toContain(item!.id);
    expect(transcript).not.toContain(SECRET);
    expect(transcript).not.toContain(grant!.ticket);
    expect(transcript).not.toContain(grant!.ticketId);
    expect((await getCard(uiId))?.state).toBe("answered");
    expect((await getCard(uiId))?.vaultTickets).toBeUndefined();

    // 5. The ticket was single use, and the answered card dropped it: the route no longer knows it.
    const again = await putCapture(grant!.ticket, SECRET);
    expect(again).toMatchObject({ status: 400, json: { error: "ticket_invalid" } });
    expect(getCardVaultTickets().size.staged).toBe(0);
  });
});
