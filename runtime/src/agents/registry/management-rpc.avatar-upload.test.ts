import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useAgentCardStoreForTests } from "../../../test/helpers/agent-cards.js";
import { findA2aSharedAvatar } from "../../a2a/profile/avatar-store.js";
import { readAgentCardName } from "../../flowdown/runtime/agent-card-names.js";
import { contactAvatarKey } from "../../flowdown/runtime/contact-avatar-key.js";
import { getContact } from "../../flowdown/runtime/contacts.js";
/**
 * `agent.avatar.upload` (the UI's picture upload) through the plugin harness:
 * the picture goes on the agent's contact card, re-encoded, as the operator's
 * choice (operator ruling, 2026-10-27), and a format the decoder cannot read
 * is refused with the formats that work, before anything is written.
 */

const tmp = mkdtempSync(join(tmpdir(), "agent-avatar-upload-"));
const configPath = join(tmp, "1p.json");

const AGENTS = ["alpha", "beta", "gamma"];

// EVERY double follows the code. The module moved into the runtime and now
// imports these modules directly, so a double left on the seam it no longer
// uses is inert: the stub is never the thing the handler calls.
vi.mock("../../canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneConfigPath: () => configPath,
  resolvePlayerOneWorkspacesDir: () => tmp,
}));

vi.mock("../../config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  composeAgentsIntoConfig: (config: unknown) => config,
  mutateConfigFile: vi.fn(),
}));

// `registeredAgentIdsFromConfig` was a seam-local helper; the moved module
// keeps its own copy over `listAgentIds`, so the double goes there.
vi.mock("../agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listAgentIds: (config: { agents?: { list?: Array<{ id: string }> } } | null) =>
    (config?.agents?.list ?? []).map((a) => a.id),
}));

// Siblings registered by the same module; not under test here.
vi.mock("../tools/rpc.js", () => ({ registerAgentToolsRpc: () => {} }));
vi.mock("../../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexUpdated: vi.fn(),
}));
vi.mock("../../chat-catalog/session-index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionIndexGet: vi.fn(),
  sessionIndexSetKind: vi.fn(),
}));
vi.mock("../../sessions/session-title-authority.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  seedAuthoritativeSessionTitle: vi.fn(),
}));
vi.mock("./profiles.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAllAgentProfiles: () =>
    [...AGENTS, "unregistered"].map((id) => ({
      agentId: id,
      name: id.toUpperCase(),
      domain: "general",
      role: "worker",
      capabilities: ["one", "two"],
      strengths: `${id} strengths`,
      antiPatterns: ["none"],
      preloadSkills: [`${id}-preload`],
    })),
  getAgentProfile: vi.fn(),
}));
vi.mock("../agent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  writeAgentProfile: vi.fn(),
  clearAgentProfileCache: vi.fn(),
}));
vi.mock("./preload-skills.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  persistPreloadSkills: vi.fn(),
}));
vi.mock("../../sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  parseAgentIdFromKey: vi.fn(),
}));
vi.mock("../session-directives/forge.js", () => ({ forgeActiveSessions: new Map() }));
vi.mock("../session-directives/flow-editor.js", () => ({ flowEditorSessions: new Map() }));

type Handler = (ctx: {
  params?: unknown;
  respond: (ok: boolean, data: Record<string, unknown>) => void;
}) => Promise<void> | void;

async function registerAndCapture(): Promise<Map<string, Handler>> {
  const { buildAgentManagementHandlers } = await import("./management-rpc.js");
  const overrides = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    // Injected so this suite never runs the real creation pipeline.
    createAgentFromSpec: vi.fn(),
  };
  return new Map(Object.entries(buildAgentManagementHandlers(overrides as never))) as Map<string, Handler>;
}

async function call(handlers: Map<string, Handler>, method: string, params?: unknown) {
  const handler = handlers.get(method);
  if (!handler) {
    throw new Error(`no handler registered for ${method}`);
  }
  let result: { ok: boolean; data: Record<string, unknown> } | undefined;
  await handler({
    params,
    respond: (ok, data) => {
      result = { ok, data };
    },
  });
  if (!result) {
    throw new Error(`${method} never responded`);
  }
  return result;
}

useAgentCardStoreForTests();
let previousStateDir: string | undefined;

beforeAll(() => {
  writeFileSync(configPath, JSON.stringify({ agents: { list: AGENTS.map((id) => ({ id })) } }));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = tmp;
});

afterAll(() => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  rmSync(tmp, { recursive: true, force: true });
});

function bmp(): Buffer {
  const b = Buffer.alloc(54 + 8 * 2, 0x80);
  b.write("BM", 0, "latin1");
  b.writeUInt32LE(b.length, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(2, 18);
  b.writeInt32LE(2, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  return b;
}

describe("agent.avatar.upload", () => {
  it("refuses a BMP with the formats that work, and writes nothing", async () => {
    const handlers = await registerAndCapture();
    const res = await call(handlers, "agent.avatar.upload", {
      agentId: "alpha",
      dataUrl: `data:image/bmp;base64,${bmp().toString("base64")}`,
    });

    expect(res.ok).toBe(false);
    expect(res.data).toMatchObject({ error: "unsupported_avatar_format" });
    expect(String(res.data.message)).toContain("PNG, JPEG, WebP, GIF, AVIF, TIFF or SVG");
    expect(readAgentCardName("alpha")?.avatarRef).toBeUndefined();
  });

  it("refuses an agent that is not registered, and makes no card for it", async () => {
    const sharp = (await import("sharp")).default;
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#4f46e5" } })
      .png()
      .toBuffer();
    const handlers = await registerAndCapture();
    const res = await call(handlers, "agent.avatar.upload", {
      agentId: "nobody",
      dataUrl: `data:image/png;base64,${png.toString("base64")}`,
    });
    expect(res).toMatchObject({ ok: false, data: { error: "agent_not_found" } });
    expect(readAgentCardName("nobody")).toBeUndefined();
  });

  it("puts a PNG on the agent's card, re-encoded as WebP, as the operator's choice", async () => {
    const sharp = (await import("sharp")).default;
    const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#4f46e5" } })
      .png()
      .toBuffer();
    const handlers = await registerAndCapture();
    const res = await call(handlers, "agent.avatar.upload", {
      agentId: "beta",
      dataUrl: `data:image/png;base64,${png.toString("base64")}`,
    });

    expect(res.ok).toBe(true);
    const card = getContact(readAgentCardName("beta")?.contactId ?? "");
    expect(card?.avatarSource).toBe("operator");
    const saved = readFileSync(findA2aSharedAvatar(contactAvatarKey(card?.id ?? ""))?.filePath ?? "");
    expect(saved.toString("latin1", 0, 4)).toBe("RIFF");
    expect(saved.toString("latin1", 8, 12)).toBe("WEBP");
    expect(existsSync(join(tmp, "beta", "avatar.webp"))).toBe(false);
  });
});
