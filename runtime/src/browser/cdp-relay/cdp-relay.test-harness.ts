import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { rawDataToString } from "../../infra/ws.js";
import type { CdpClientFrame, CdpRelayAttachResult, CdpServerFrame } from "./contract.js";
import { CdpRelayNodeError, type CdpRelayTransport } from "./endpoint.js";

/**
 * Two fake nodes that speak the `browser.cdp` contract.
 *
 * The scripted one lets a test decide exactly when a reply lands and in what
 * order, which is the only way to pin ordering and the frames that arrive while
 * a reply is outstanding. The Chromium one is the real thing behind the same
 * three calls: a page-scoped CDP session, which is what a `chrome.debugger`
 * attachment is, so what passes through it is what will pass through the
 * extension.
 */

export type ScriptedNodeCall = { action: "attach" | "send" | "detach"; frame?: CdpClientFrame };

export type ScriptedNode = {
  transport: CdpRelayTransport;
  /** Every call the relay made, in the order it made them. */
  readonly calls: ScriptedNodeCall[];
  /** The frames the relay forwarded, in the order the node received them. */
  readonly forwarded: CdpClientFrame[];
  readonly detachCount: number;
  /** Answer the command with this id, whenever the test chooses. */
  reply(id: number, frame: CdpServerFrame): void;
  /** Refuse the command with this id, as a node error with its own code. */
  refuse(id: number, code: string, message: string): void;
  /** Ids still waiting for an answer. */
  pendingIds(): number[];
};

export function createScriptedNode(
  options: {
    attach?: Partial<CdpRelayAttachResult>;
    /** Answer every forwarded frame at once with `{}`, for tests about something else. */
    autoReply?: boolean;
    onAttach?: () => void | Promise<void>;
  } = {},
): ScriptedNode {
  const attach: CdpRelayAttachResult = {
    targetId: "TAB-TARGET-1",
    sessionId: "TAB-SESSION-1",
    url: "https://example.test/one",
    title: "One",
    browser: {
      product: "Chrome/141.0.0.0",
      protocolVersion: "1.3",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
    },
    ...options.attach,
  };
  const calls: ScriptedNodeCall[] = [];
  const forwarded: CdpClientFrame[] = [];
  const pending = new Map<number, { resolve: (frame: CdpServerFrame) => void; reject: (err: Error) => void }>();
  let detachCount = 0;

  return {
    get calls() {
      return calls;
    },
    get forwarded() {
      return forwarded;
    },
    get detachCount() {
      return detachCount;
    },
    pendingIds: () => [...pending.keys()],
    reply(id, frame) {
      const entry = pending.get(id);
      if (!entry) {
        throw new Error(`no pending command with id ${id}`);
      }
      pending.delete(id);
      entry.resolve(frame);
    },
    refuse(id, code, message) {
      const entry = pending.get(id);
      if (!entry) {
        throw new Error(`no pending command with id ${id}`);
      }
      pending.delete(id);
      entry.reject(new CdpRelayNodeError(code, message));
    },
    transport: {
      label: "Fake browser",
      async attach() {
        calls.push({ action: "attach" });
        await options.onAttach?.();
        return attach;
      },
      send(frame) {
        calls.push({ action: "send", frame });
        forwarded.push(frame);
        if (options.autoReply) {
          return Promise.resolve({ id: frame.id, result: {} });
        }
        return new Promise<CdpServerFrame>((resolve, reject) => {
          pending.set(frame.id, { resolve, reject });
        });
      },
      async detach() {
        calls.push({ action: "detach" });
        detachCount += 1;
      },
    },
  };
}

const CHROMIUM_HEADLESS_SHELL_RELATIVE = path.join(
  "chromium_headless_shell-1228",
  "chrome-headless-shell-linux64",
  "chrome-headless-shell",
);

/**
 * Where Playwright keeps the headless shell, looked up in more than one place.
 *
 * `os.homedir()` alone is not enough: the suite's setup gives every test an
 * isolated `$HOME` (`test/test-env.ts`), so a shell installed in the
 * developer's own cache is invisible from inside a test and every chromium
 * case in this directory skips itself without saying why. `os.userInfo()`
 * reads the password database rather than the environment, so it still names
 * the real user, and `PLAYWRIGHT_BROWSERS_PATH` is Playwright's own override.
 */
function chromiumHeadlessShellRoots(): string[] {
  const roots: string[] = [];
  const override = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (override) {
    roots.push(override);
  }
  roots.push(path.join(os.homedir(), ".cache", "ms-playwright"));
  try {
    roots.push(path.join(os.userInfo().homedir, ".cache", "ms-playwright"));
  } catch {
    // No password-database entry; the environment's own home is all there is.
  }
  return [...new Set(roots)];
}

export function resolveChromiumHeadlessShell(): string | null {
  for (const root of chromiumHeadlessShellRoots()) {
    const candidate = path.join(root, CHROMIUM_HEADLESS_SHELL_RELATIVE);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Installed AND able to start. The runners' plain image shares its home, and so
 * the shell Playwright downloaded there, with the image that carries Chromium's
 * system libraries; without them the shell cannot load (exit 127, "error while
 * loading shared libraries"), and these suites skip as they do where no shell
 * is installed, rather than failing on the machine instead of the code.
 */
export function hasChromiumHeadlessShell(): boolean {
  const executable = resolveChromiumHeadlessShell();
  if (!executable) {
    return false;
  }
  return spawnSync(executable, ["--version"], { stdio: "ignore", timeout: 15_000 }).status === 0;
}

export type ChromiumNode = {
  transport: CdpRelayTransport;
  /** Every raw event frame the browser pushed, for the relay to deliver. */
  onEvent(listener: (frame: CdpServerFrame) => void): void;
  /** Drop the page session the way Chrome's Cancel button does. */
  forceDetach(): Promise<void>;
  stop(): Promise<void>;
};

/**
 * A node backed by a real headless Chromium, attached to one page the way the
 * extension attaches to one tab.
 *
 * `Target.attachToTarget {flatten: true}` gives a page-scoped session, which is
 * the same kind of session `chrome.debugger.attach({tabId})` gives: the browser
 * target is on the other side of it, which is exactly the half the relay shims.
 */
export async function startChromiumNode(): Promise<ChromiumNode> {
  const executable = resolveChromiumHeadlessShell();
  if (!executable) {
    throw new Error("no Playwright headless shell installed; run `npx playwright install chromium-headless-shell`");
  }
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-cdp-relay-"));
  const child: ChildProcess = spawn(
    executable,
    [
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      // Playwright's own launcher passes this, and without it Chrome asks the
      // system keyring for the password store over D-Bus. On a machine with no
      // keyring -- a container, or WSL -- that call hangs and takes the network
      // service with it: navigation gets as far as `Network.requestWillBeSent`
      // and the request never leaves. It cost an hour to find, so it is written
      // down here rather than in a commit message.
      "--password-store=basic",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const browserWsUrl = await new Promise<string>((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error("chromium did not report a devtools endpoint")), 30_000);
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
      const match = /DevTools listening on (ws:\S+)/.exec(stderr);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    // A shell that is installed but cannot start (a container without
    // Chromium's system libraries) exits at once: say so, with its stderr,
    // rather than waiting out the timer for an endpoint that never comes.
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      const why = `code=${code} signal=${signal}`;
      reject(new Error(`chromium exited before its devtools endpoint (${why}): ${stderr.trim()}`));
    });
  });

  const socket = new WebSocket(browserWsUrl, { maxPayload: 256 * 1024 * 1024 });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (frame: CdpServerFrame) => void; reject: (err: Error) => void }>();
  const eventListeners: Array<(frame: CdpServerFrame) => void> = [];
  let attachedSessionId = "";

  socket.on("message", (raw) => {
    const frame = JSON.parse(rawDataToString(raw)) as CdpServerFrame;
    if (typeof frame.id === "number") {
      const entry = pending.get(frame.id);
      pending.delete(frame.id);
      entry?.resolve(frame);
      return;
    }
    if (
      frame.method === "Target.detachedFromTarget" &&
      (frame.params as { sessionId?: string } | undefined)?.sessionId === attachedSessionId
    ) {
      // `chrome.debugger.onDetach` is not a CDP frame, so an extension has to
      // say the news in the protocol's own words on the session that went.
      // `Inspector.detached` is what Chrome itself sends a page-scoped client
      // when its session ends, so it is what the extension must synthesise --
      // and doing it here is the harness standing in for that half.
      for (const listener of eventListeners) {
        listener({ method: "Inspector.detached", sessionId: attachedSessionId, params: { reason: "target_closed" } });
      }
      return;
    }
    for (const listener of eventListeners) {
      listener(frame);
    }
  });
  socket.on("close", () => {
    for (const entry of pending.values()) {
      entry.reject(new Error("browser socket closed"));
    }
    pending.clear();
  });

  const rawSend = async (message: CdpClientFrame): Promise<CdpServerFrame> => {
    const id = nextId++;
    const frame: CdpServerFrame = await new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ ...message, id }));
    });
    // The node hands the relay back a frame that answers the id the relay used,
    // which is what the extension does with `chrome.debugger.sendCommand`.
    return { ...frame, id: message.id };
  };

  const command = async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
    const frame = await rawSend({ id: 0, method, ...(params ? { params } : {}), ...(sessionId ? { sessionId } : {}) });
    if (frame.error) {
      throw new Error(`${method}: ${frame.error.message}`);
    }
    return frame.result as Record<string, unknown>;
  };

  return {
    onEvent(listener) {
      eventListeners.push(listener);
    },
    async forceDetach() {
      await command("Target.detachFromTarget", { sessionId: attachedSessionId });
    },
    async stop() {
      try {
        socket.close();
      } catch {
        // already gone
      }
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
    transport: {
      label: "Headless Chromium",
      async attach(): Promise<CdpRelayAttachResult> {
        const targets = (await command("Target.getTargets")) as {
          targetInfos: Array<{ targetId: string; type: string; url: string; title: string }>;
        };
        const page = targets.targetInfos.find((target) => target.type === "page");
        if (!page) {
          throw new Error("no page target to attach");
        }
        const attached = (await command("Target.attachToTarget", {
          targetId: page.targetId,
          flatten: true,
        })) as { sessionId: string };
        attachedSessionId = attached.sessionId;
        const version = (await command("Browser.getVersion")) as {
          product: string;
          protocolVersion: string;
          userAgent: string;
        };
        return {
          targetId: page.targetId,
          sessionId: attached.sessionId,
          url: page.url,
          title: page.title,
          browser: {
            product: version.product,
            protocolVersion: version.protocolVersion,
            userAgent: version.userAgent,
          },
        };
      },
      send: rawSend,
      async detach() {
        if (attachedSessionId) {
          await command("Target.detachFromTarget", { sessionId: attachedSessionId }).catch(() => {});
        }
      },
    },
  };
}
