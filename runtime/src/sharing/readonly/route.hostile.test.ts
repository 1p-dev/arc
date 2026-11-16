/**
 * A read-only copy under attack, through the real arm, the real route and a
 * real `1p.db`: the public page serves the copy's snapshot and nothing else,
 * needs and honors no sign-in, answers every miss with one 404, never runs an
 * uploaded file on this origin, and End deletes it while New link kills the
 * old link. A file is addressed by its own id, never by its place.
 */

import fs from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { resetA2aPeerRateLimitsForTests } from "../../a2a/http/peer-rate-limit.js";
import { deriveShareToken, findShareByToken } from "../link.js";
import type { ShareAuthority } from "../types.js";
import {
  createReadonlyShare,
  endReadonlyShare,
  rotateReadonlyShare,
  sweepExpiredReadonlyCopies,
  updateReadonlyShare,
} from "./arm.js";
import { READONLY_PAGE_SCRIPT_HASH } from "./page-script.js";
import { readonlyHttpHandler, resetReadonlyReadLimitForTests } from "./route.js";
import { readonlyRoot } from "./snapshot-store.js";
import { getReadonlyCopy } from "./store.js";
import type { TakeReadonlyDeps } from "./take.js";
import type { ReadonlySnapshot } from "./types.js";

const ORIGIN = "https://p1.example";
const CHAT = "agent:general:dashboard:copied-chat";
const SECRET = "sk-live-route-test-0123456789SECRET"; // secret-scan-ok: a made-up value the mask must catch
const PERSON: ShareAuthority = { kind: "operator", connection: { personDriven: true } };
// A 1x1 PNG.
const PNG =
  /* secret-scan-ok: a 1x1 PNG */ "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

let env: A2aTestEnvironment;
let server: Server;
let base: string;
let workspace: string;
let messages: unknown[];

function manifest(refs: Array<{ path: string; fileName: string; mimeType: string }>): string {
  return `<chat-attachments>${JSON.stringify(refs.map((ref) => ({ workspaceId: "ws-1", size: 1, ...ref })))}</chat-attachments>`;
}

const deps: TakeReadonlyDeps = {
  readMessages: async () => messages,
  secretValues: async () => [SECRET],
  agentMessages: () => "show",
  operatorName: () => "Frank",
  agentName: () => "Mai",
  chatTitle: () => "Quarterly plan",
  workspaceRoot: async () => workspace,
  // The copied chat's agent may use every upload but the one this test refuses.
  access: async (ref) => {
    if (ref.path.endsWith("refused.txt")) {
      throw new Error("no access");
    }
  },
};

beforeEach(async () => {
  env = createA2aTestEnvironment("sharing-readonly-");
  vi.stubEnv("PLAYER_ONE_GATEWAY_PUBLIC_URL", ORIGIN);
  resetA2aPeerRateLimitsForTests();
  resetReadonlyReadLimitForTests();
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "readonly-ws-"));
  fs.mkdirSync(path.join(workspace, "uploads"));
  fs.writeFileSync(
    path.join(workspace, "uploads", "chart.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  );
  fs.writeFileSync(path.join(workspace, "uploads", "notes.txt"), `remember ${SECRET}`);
  fs.writeFileSync(path.join(workspace, "uploads", "fake.png"), "<html><script>alert(3)</script></html>");
  fs.writeFileSync(path.join(workspace, "uploads", "refused.txt"), "the agent may not use this");
  fs.writeFileSync(path.join(workspace, ".env"), `KEY=${SECRET}`);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "readonly-outside-"));
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside the workspace");
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(workspace, "uploads", "link.txt"));
  messages = [
    {
      role: "user",
      timestamp: 1,
      content: [
        {
          type: "text",
          text: `Here is the plan, key ${SECRET}\n\n${manifest([
            { path: "uploads/chart.svg", fileName: "chart.svg", mimeType: "image/svg+xml" },
            { path: "uploads/notes.txt", fileName: "notes.txt", mimeType: "text/plain" },
            { path: ".env", fileName: "env", mimeType: "text/plain" },
            { path: "uploads/link.txt", fileName: "link.txt", mimeType: "text/plain" },
            { path: "../../etc/passwd", fileName: "passwd", mimeType: "text/plain" },
            { path: "uploads/fake.png", fileName: "fake.png", mimeType: "image/png" },
            { path: "uploads/refused.txt", fileName: "refused.txt", mimeType: "text/plain" },
          ])}`,
        },
        { type: "image", data: PNG, mimeType: "image/png", fileName: "dot.png" },
      ],
    },
    {
      role: "assistant",
      timestamp: 2,
      content: [{ type: "text", text: "Read it. **Looks good.** <script>alert(2)</script>" }],
    },
  ];
  server = createServer((req, res) => {
    void readonlyHttpHandler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(418);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
  env.dispose();
  fs.rmSync(workspace, { recursive: true, force: true });
});

async function made(overrides: Partial<Parameters<typeof createReadonlyShare>[1]> = {}, now = Date.now()) {
  const result = await createReadonlyShare(PERSON, { sessionKey: CHAT, ...overrides }, now, deps);
  if (!result.ok || !result.link) {
    throw new Error(`no copy: ${JSON.stringify(result)}`);
  }
  return { id: result.view.shareId, path: new URL(result.link).pathname, link: result.link };
}

/** A file's address in the copy's snapshot, by its name: left-out files have one too, and serve nothing. */
function addressOf(copyId: string, name: string): string {
  const snapshot = JSON.parse(
    fs.readFileSync(path.join(readonlyRoot(), copyId, "snapshot.json"), "utf8"),
  ) as ReadonlySnapshot;
  const id = snapshot.files.find((file) => file.name === name)?.id;
  if (!id) {
    throw new Error(`no file named ${name}`);
  }
  return id;
}

function get(urlPath: string, headers: Record<string, string> = {}) {
  return fetch(`${base}${urlPath}`, { headers, redirect: "manual" });
}

/** A request whose path goes out byte for byte: `fetch` resolves `..` and `%2e%2e` before sending. */
function rawGet(urlPath: string): Promise<{ status: number; body: string }> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: urlPath, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("the page", () => {
  it("serves the snapshot, masked and inert, from the instance's own address", async () => {
    const copy = await made();
    expect(copy.link.startsWith(`${ORIGIN}/__a2a__/read/`)).toBe(true);
    const res = await get(copy.path);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Quarterly plan");
    expect(body).toContain("Here is the plan, key [masked]");
    expect(body).toContain("<strong>Looks good.</strong>");
    expect(body).not.toContain(SECRET);
    // One script, the page's own (its file panel), outside the content, and nothing from the chat runs:
    // the agent's "<script>" is text.
    expect(body.match(/<script/gi)).toHaveLength(1);
    expect(body.indexOf("<script>")).toBeGreaterThan(body.indexOf("</main>"));
    expect(body).toContain("&lt;script&gt;alert(2)&lt;/script&gt;");
    expect(res.headers.get("content-security-policy")).toMatch(/default-src 'none'/);
    expect(res.headers.get("content-security-policy")).toContain(`script-src ${READONLY_PAGE_SCRIPT_HASH}`);
    expect(res.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    expect(res.headers.get("x-robots-tag")).toContain("noindex");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("needs no sign-in and honors none: a cookie and a bearer token change nothing", async () => {
    const copy = await made();
    const plain = await (await get(copy.path)).text();
    const signedIn = await (
      await get(copy.path, { cookie: "session=operator; p1_auth=yes", authorization: "Bearer operator-token" })
    ).text();
    expect(signedIn).toBe(plain);
  });

  it("counts its views", async () => {
    const copy = await made();
    await get(copy.path);
    await get(copy.path);
    await fetch(`${base}${copy.path}`, { method: "HEAD" });
    expect(getReadonlyCopy(copy.id)?.views).toBe(2);
  });

  it("is a snapshot, not the live chat", async () => {
    const copy = await made();
    messages.push({ role: "assistant", content: [{ type: "text", text: "A later reply" }] });
    expect(await (await get(copy.path)).text()).not.toContain("A later reply");
    const updated = await updateReadonlyShare(PERSON, { shareId: copy.id }, Date.now() + 1000, deps);
    expect(updated.ok).toBe(true);
    expect(await (await get(copy.path)).text()).toContain("A later reply");
  });

  it("is stored apart from the chat, under the state dir's own folder", async () => {
    const copy = await made();
    expect(fs.existsSync(path.join(readonlyRoot(), copy.id, "snapshot.json"))).toBe(true);
  });
});

describe("its files", () => {
  it("serve an image inline and anything else as a sandboxed download", async () => {
    const copy = await made();
    const image = await get(`${copy.path}/f/${addressOf(copy.id, "dot.png")}`);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    const svg = await get(`${copy.path}/f/${addressOf(copy.id, "chart.svg")}`);
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toBe("application/octet-stream");
    expect(svg.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(svg.headers.get("content-security-policy")).toContain("sandbox");
  });

  it("are what their bytes are, not what the message said: an HTML file named as a PNG is a download", async () => {
    const copy = await made();
    const fake = await get(`${copy.path}/f/${addressOf(copy.id, "fake.png")}`);
    expect(fake.status).toBe(200);
    expect(fake.headers.get("content-type")).toBe("application/octet-stream");
    expect(fake.headers.get("content-disposition")).toMatch(/^attachment/);
  });

  it("leave out an upload the copied chat's agent may not use", async () => {
    const copy = await made();
    expect((await get(`${copy.path}/f/${addressOf(copy.id, "refused.txt")}`)).status).toBe(404);
  });

  it("mask a text attachment", async () => {
    const copy = await made();
    const notes = await (await get(`${copy.path}/f/${addressOf(copy.id, "notes.txt")}`)).text();
    expect(notes).toBe("remember [masked]");
  });

  it("leave out a hidden file, a symbolic link out of the workspace and a traversal, and serve none of them", async () => {
    const copy = await made();
    for (const name of ["env", "link.txt", "passwd"]) {
      const address = addressOf(copy.id, name);
      expect((await get(`${copy.path}/f/${address}`)).status, name).toBe(404);
      expect((await get(`${copy.path}/p/${address}`)).status, name).toBe(404);
    }
    const page = await (await get(copy.path)).text();
    expect(page).toContain("(no longer available)");
    expect(page).not.toContain("outside the workspace");
  });

  it("have addresses of their own: the page links them, the same file has another in another copy", async () => {
    const copy = await made();
    const address = addressOf(copy.id, "dot.png");
    expect(address).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(await (await get(copy.path)).text()).toContain(`/f/${address}"`);
    const other = await made();
    expect(addressOf(other.id, "dot.png")).not.toBe(address);
    expect((await get(`${other.path}/f/${address}`)).status).toBe(404);
  });
});

describe("one answer for every miss", () => {
  it.each([
    ["a token that never existed", () => `/__a2a__/read/${"A".repeat(43)}`],
    ["a short token", () => "/__a2a__/read/abc"],
    ["a dot-dot path", (p: string) => `${p}/f/../../../1p.db`],
    ["an encoded traversal", (p: string) => `${p}/f/%2e%2e%2f1p.db`],
    ["an encoded slash in the token", (p: string) => `${p.replace(/\/[^/]+$/, "")}/..%2F..%2Fsharing`],
    ["a file's place, not its address", (p: string) => `${p}/f/0`],
    ["a file's place on the preview", (p: string) => `${p}/p/1`],
    ["a file out of range", (p: string) => `${p}/f/99`],
    ["a negative file", (p: string) => `${p}/f/-1`],
    ["another path under the copy", (p: string) => `${p}/snapshot.json`],
    ["the bare prefix", () => "/__a2a__/read"],
  ])("%s is a 404", async (_label, pathFor) => {
    const copy = await made();
    const res = await rawGet(pathFor(copy.path));
    expect(res.status).toBe(404);
    expect(res.body).toContain("This share has ended, or the link is wrong");
  });

  it("refuses anything but reading", async () => {
    const copy = await made();
    const res = await fetch(`${base}${copy.path}`, { method: "POST", body: "{}" });
    expect(res.status).toBe(405);
  });

  it("a files share's link token never opens a copy, and a copy's token is no share link", async () => {
    const copy = await made();
    const shareToken = deriveShareToken(copy.id, 0); // secret-scan-ok: derived in the test, not a literal
    expect((await get(`/__a2a__/read/${shareToken}`)).status).toBe(404);
    const copyToken = copy.path.split("/").at(-1) ?? ""; // secret-scan-ok: read from the link the test made
    expect(findShareByToken(copyToken)).toBeNull();
  });

  it("slows down an address that keeps guessing", async () => {
    let status = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      status = (await get(`/__a2a__/read/${"B".repeat(42)}${attempt % 10}`)).status;
    }
    expect(status).toBe(429);
  });
});

describe("New link, End and expiry", () => {
  it("New link kills the old link at once and keeps the copy and its views", async () => {
    const copy = await made();
    await get(copy.path);
    const moved = await rotateReadonlyShare(PERSON, { shareId: copy.id });
    if (!moved.ok || !moved.link) {
      throw new Error("not rotated");
    }
    expect((await get(copy.path)).status).toBe(404);
    expect((await get(new URL(moved.link).pathname)).status).toBe(200);
    expect(getReadonlyCopy(copy.id)?.views).toBe(2);
  });

  it("End deletes the copy: its row, its snapshot and its link", async () => {
    const copy = await made();
    const ended = await endReadonlyShare(PERSON, { shareId: copy.id });
    expect(ended).toMatchObject({ ok: true, view: { state: "ended" } });
    expect(getReadonlyCopy(copy.id)).toBeNull();
    expect(fs.existsSync(path.join(readonlyRoot(), copy.id))).toBe(false);
    expect((await get(copy.path)).status).toBe(404);
  });

  it("a copy past its expiry is not served, and the sweep deletes it", async () => {
    const copy = await made({ expiresInDays: 1 }, Date.now() - 2 * 24 * 60 * 60 * 1000);
    expect((await get(copy.path)).status).toBe(404);
    expect(await sweepExpiredReadonlyCopies()).toBe(1);
    expect(getReadonlyCopy(copy.id)).toBeNull();
    expect(fs.existsSync(path.join(readonlyRoot(), copy.id))).toBe(false);
  });
});

describe("who may do what", () => {
  it("only a person or an approved card makes or updates a copy, never an agent", async () => {
    const agent: ShareAuthority = { kind: "agent", agentId: "general", sessionKey: CHAT };
    const service: ShareAuthority = { kind: "operator", connection: { personDriven: false } };
    for (const authority of [agent, service]) {
      expect(await createReadonlyShare(authority, { sessionKey: CHAT }, Date.now(), deps)).toMatchObject({
        ok: false,
        code: "authority_refused",
      });
    }
    const card = await createReadonlyShare(
      { kind: "decision", requestId: "r-1" },
      { sessionKey: CHAT },
      Date.now(),
      deps,
    );
    expect(card.ok).toBe(true);
    if (card.ok) {
      expect(await updateReadonlyShare(agent, { shareId: card.view.shareId }, Date.now(), deps)).toMatchObject({
        ok: false,
        code: "authority_refused",
      });
    }
  });

  it("the copied chat's own agent may end or rotate it; another chat's agent may not, and gets no link", async () => {
    const copy = await made();
    const stranger: ShareAuthority = { kind: "agent", agentId: "general", sessionKey: "agent:general:dashboard:other" };
    expect(await endReadonlyShare(stranger, { shareId: copy.id })).toMatchObject({
      ok: false,
      code: "authority_refused",
    });
    const own: ShareAuthority = { kind: "agent", agentId: "general", sessionKey: CHAT };
    const moved = await rotateReadonlyShare(own, { shareId: copy.id });
    expect(moved).toMatchObject({ ok: true, link: null });
    expect(await endReadonlyShare(own, { shareId: copy.id })).toMatchObject({ ok: true });
  });
});
