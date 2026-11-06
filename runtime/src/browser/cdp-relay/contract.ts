/**
 * The wire contract for `browser.cdp`, the node verb that carries raw Chrome
 * DevTools Protocol frames between this runtime and a person's own browser.
 *
 * The Sidekick extension attaches to one tab with `chrome.debugger` and
 * relays the protocol; the runtime turns that into a CDP endpoint Playwright
 * can dial, so every browser tool works on the person's tab unchanged
 * (operator ruling 2026-09-20, `private-repo/1p/plans/sidekick/sections/30-extension.md`).
 *
 * Both halves are built from this file's shapes. It is the agreement, not the
 * runtime's private view: the verb itself lives in `infra/sidekick-contract.ts`
 * beside the rest of the browser surface, and the extension mirrors these
 * types. Neither side changes them alone.
 */

/**
 * A frame a CDP client sends: a command with a caller-chosen id.
 *
 * `sessionId` is the flat-session addressing of `Target.setAutoAttach
 * {flatten: true}`. Absent means the frame is addressed to the browser target,
 * which is exactly the half a tab-scoped `chrome.debugger` attachment does not
 * have -- see `shims.ts`.
 */
export type CdpClientFrame = {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
};

/** The CDP error envelope, as Chrome sends it. */
export type CdpErrorBody = {
  code: number;
  message: string;
  data?: string;
};

/**
 * A frame a CDP server sends: either a reply to an id, or an event.
 *
 * One type for both because that is what the wire carries and what the
 * extension forwards: `chrome.debugger.sendCommand` resolves to a reply and
 * `chrome.debugger.onEvent` produces an event, and the relay treats a frame
 * with an `id` as the former and a frame with a `method` as the latter.
 */
export type CdpServerFrame = {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: CdpErrorBody;
  sessionId?: string;
};

/** What `attach` puts up Chrome's debugging banner for, and answers with. */
export type CdpRelayAttachResult = {
  /** The tab's CDP target id, as the browser knows it. */
  targetId: string;
  /** The session the extension attached; every forwarded frame is addressed to it. */
  sessionId: string;
  url: string;
  title: string;
  /**
   * The browser's own identity, which is the only honest source for
   * `Browser.getVersion`: there is no browser target behind a tab attachment.
   */
  browser: {
    product: string;
    protocolVersion: string;
    userAgent: string;
  };
};

export type CdpRelaySendResult = {
  /** The raw reply frame, exactly as the browser produced it. */
  message: CdpServerFrame;
};

export type CdpRelayDetachResult = {
  ok: true;
};

/**
 * The payload of `SIDEKICK_CDP_EVENT`, which carries one CDP event frame up from
 * the browser.
 *
 * One event per frame, never a batch: a batch would have to define its own
 * ordering rules on top of the protocol's, and the protocol already has them.
 * The event's NAME lives with the verb in `infra/sidekick-contract.ts`, because
 * the two halves of a relay are one agreement and the extension pins that file.
 */
export type SidekickCdpEventPayload = {
  payload: CdpServerFrame;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Read an `attach` answer, refusing anything that would leave the relay
 * guessing.
 *
 * Strict on purpose: the three identifiers below are what every shim is built
 * from, and a relay that ran with an empty `sessionId` would address every
 * forwarded frame at nothing and fail one command at a time instead of once,
 * here, with a sentence saying which field was missing.
 */
export function parseCdpRelayAttachResult(value: unknown): CdpRelayAttachResult {
  if (!isRecord(value)) {
    throw new Error("browser.cdp attach: expected an object");
  }
  const targetId = readString(value.targetId).trim();
  const sessionId = readString(value.sessionId).trim();
  if (!targetId) {
    throw new Error("browser.cdp attach: missing targetId");
  }
  if (!sessionId) {
    throw new Error("browser.cdp attach: missing sessionId");
  }
  const browser = isRecord(value.browser) ? value.browser : {};
  const product = readString(browser.product).trim();
  if (!product) {
    throw new Error("browser.cdp attach: missing browser.product");
  }
  return {
    targetId,
    sessionId,
    url: readString(value.url),
    title: readString(value.title),
    browser: {
      product,
      protocolVersion: readString(browser.protocolVersion).trim() || "1.3",
      userAgent: readString(browser.userAgent),
    },
  };
}

/** Read a `send` answer: one raw reply frame, and nothing else is usable. */
export function parseCdpRelaySendResult(value: unknown): CdpServerFrame {
  if (!isRecord(value)) {
    throw new Error("browser.cdp send: expected an object");
  }
  const message = value.message;
  if (!isRecord(message)) {
    throw new Error("browser.cdp send: missing message");
  }
  return message as CdpServerFrame;
}

/** Read one `sidekick.cdp.event` payload: the raw event frame the browser sent. */
export function parseSidekickCdpEventPayload(value: unknown): CdpServerFrame | null {
  if (!isRecord(value)) {
    return null;
  }
  const payload = value.payload;
  if (!isRecord(payload)) {
    return null;
  }
  return payload as CdpServerFrame;
}
