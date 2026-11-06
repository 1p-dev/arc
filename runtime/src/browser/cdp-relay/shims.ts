import type { CdpClientFrame, CdpErrorBody, CdpRelayAttachResult, CdpServerFrame } from "./contract.js";

/**
 * The browser half of the protocol, answered here because there is nothing on
 * the other side to answer it.
 *
 * A `chrome.debugger` attachment is a TAB. Everything Playwright addresses to
 * the browser target -- every frame with no `sessionId` -- has no counterpart
 * in the extension, so the relay either answers it from what `attach` returned
 * or refuses it. Nothing here invents a success: a command the relay cannot
 * answer honestly comes back to Playwright as a CDP error, because a fabricated
 * `{}` turns a refusal the caller could read into a hang somewhere later.
 *
 * Every entry says what asks for it. The list was taken from Playwright's own
 * source (`CRBrowser.connect` and `CRBrowserContext` in playwright-core
 * 1.61.1) and confirmed by running `chromium.connectOverCDP` against a
 * recording stub: the root-session traffic at connect is, in order,
 * `Browser.getVersion`, `Target.setAutoAttach`, `Browser.setDownloadBehavior`
 * and `Target.getTargetInfo`.
 */

/**
 * The auto-attach filter a `chrome.debugger` attachment needs, and Playwright
 * does not send.
 *
 * Playwright sends `Target.setAutoAttach {autoAttach, waitForDebuggerOnStart,
 * flatten}` on the PAGE session with no filter at all, and the relay forwards
 * raw frames, so nothing on the extension's side puts one in. Without it the
 * attachment picks up the browser and tab targets a `chrome.debugger` session
 * cannot hold, and from Chrome 126 on it stops discovering out-of-process
 * frames -- so a click inside a cross-site iframe has nothing to land on.
 *
 * The list is playwright-crx's, which solved this inside an extension: exclude
 * the two target types an extension cannot own, then a bare `{}` that matches
 * everything else. The port guards that last entry on Chrome 126 because it
 * does nothing before then, and the relay can make the same check honestly --
 * `attach` carried the browser's user agent up.
 */
export const CDP_AUTO_ATTACH_EXCLUSIONS = [
  { exclude: true, type: "browser" },
  { exclude: true, type: "tab" },
] as const;
const CDP_AUTO_ATTACH_CATCH_ALL_MIN_CHROME = 126;

function chromeMajorVersion(userAgent: string): number | null {
  const match = /Chrome\/(\d+)\./.exec(userAgent);
  const major = match?.[1] ? Number.parseInt(match[1], 10) : Number.NaN;
  return Number.isFinite(major) ? major : null;
}

export function autoAttachFilterFor(userAgent: string): Array<Record<string, unknown>> {
  const major = chromeMajorVersion(userAgent);
  // A user agent the relay cannot read is treated as current, because the
  // catch-all is what every browser this extension installs on needs and its
  // only cost on an older one is being ignored.
  const catchAll = major === null || major >= CDP_AUTO_ATTACH_CATCH_ALL_MIN_CHROME;
  return [...CDP_AUTO_ATTACH_EXCLUSIONS.map((entry) => ({ ...entry })), ...(catchAll ? [{}] : [])];
}

/**
 * A frame on its way to the node, with the one rewrite the far side needs.
 *
 * "Raw" is the contract and this is the single exception to it, named here so
 * it cannot happen quietly anywhere else. It replaces any filter the caller
 * sent rather than merging: a filter that does not exclude the browser and tab
 * targets is one a `chrome.debugger` attachment cannot honour, and Playwright's
 * Chromium path sends none, so today it replaces nothing.
 */
export function rewriteFrameForAttachment(frame: CdpClientFrame, state: CdpShimState): CdpClientFrame {
  if (frame.method !== "Target.setAutoAttach") {
    return frame;
  }
  return {
    ...frame,
    params: { ...frame.params, filter: autoAttachFilterFor(state.attach.browser.userAgent) },
  };
}

/** Chrome's own codes: -32601 unknown method, -32602 bad params, -32000 server. */
export const CDP_METHOD_NOT_FOUND = -32601;
export const CDP_INVALID_PARAMS = -32602;
export const CDP_SERVER_ERROR = -32000;

export type CdpShimOutcome =
  | {
      kind: "result";
      result: Record<string, unknown>;
      /**
       * Emit `Target.attachedToTarget` for the attached tab BEFORE this reply.
       * Real Chrome announces its targets ahead of the `Target.setAutoAttach`
       * response, and Playwright's connect only waits for the pages it knows
       * about by then: announce it after and `connectOverCDP` resolves with a
       * browser that has no pages until the next turn of the event loop.
       */
      announceAttachedTarget?: boolean;
    }
  | { kind: "error"; error: CdpErrorBody }
  /** `Target.detachFromTarget` naming the relay's own session: end everything. */
  | { kind: "detach" }
  /**
   * Addressed to the browser target, but the tab can honestly answer it for its
   * own children: forward it to the node on the attached session.
   */
  | { kind: "forward-to-attached-session" };

export type CdpShimState = {
  attach: CdpRelayAttachResult;
  /** The relay's own browser target. There is no browser target behind a tab. */
  browserTargetId: string;
  /**
   * The relay's name for the one context it exposes.
   *
   * Playwright asserts that an attached target carries a `browserContextId`
   * (`CRBrowser._onAttachedToTarget`) and then looks it up among the contexts
   * it created, finding none and falling back to the default context. So the
   * value only has to be stable and non-empty. It is deliberately the relay's
   * own and not the person's real profile id: the contract does not carry that
   * id, and every command that would quote it back at the browser is answered
   * here rather than forwarded, so an invented one never leaves the runtime.
   */
  browserContextId: string;
  /** Whether the attached tab has already been announced to this client. */
  announced: boolean;
};

/** The one tab the relay serves, in `Target.TargetInfo` shape. */
export function attachedTargetInfo(state: CdpShimState): Record<string, unknown> {
  return {
    targetId: state.attach.targetId,
    type: "page",
    title: state.attach.title,
    url: state.attach.url,
    attached: true,
    canAccessOpener: false,
    browserContextId: state.browserContextId,
  };
}

/** The `Target.attachedToTarget` frame that puts that tab in front of Playwright. */
export function attachedToTargetFrame(state: CdpShimState): CdpServerFrame {
  return {
    method: "Target.attachedToTarget",
    params: {
      sessionId: state.attach.sessionId,
      targetInfo: attachedTargetInfo(state),
      // The person's tab was already running when the extension attached to it.
      // Saying it is waiting for a debugger would be a lie about a tab that is
      // rendering, and Playwright would hold its initialization for a resume
      // that means nothing here.
      waitingForDebugger: false,
    },
  };
}

/** The `Target.detachedFromTarget` frame that closes that tab cleanly. */
export function detachedFromTargetFrame(state: CdpShimState): CdpServerFrame {
  return {
    method: "Target.detachedFromTarget",
    params: {
      sessionId: state.attach.sessionId,
      // Deprecated in the protocol and still what Playwright reads
      // (`CRBrowser._onDetachedFromTarget` keys its pages by it).
      targetId: state.attach.targetId,
    },
  };
}

function notServed(method: string, why: string): CdpShimOutcome {
  return {
    kind: "error",
    error: {
      code: CDP_METHOD_NOT_FOUND,
      message: `${method} is not served by the Sidekick browser relay: ${why}`,
    },
  };
}

/**
 * Answer one frame addressed to the browser target.
 *
 * Called only for frames with no `sessionId`. A frame that carries one belongs
 * to a session the extension owns and is forwarded untouched.
 */
export function answerBrowserLevelFrame(frame: CdpClientFrame, state: CdpShimState): CdpShimOutcome {
  const params = frame.params ?? {};
  switch (frame.method) {
    // `CRBrowser.connect` sends this first and reads `product`, `revision` and
    // `userAgent` off it: the product gives `browser.version()`, and the
    // user-agent decides whether Playwright treats the browser as headful. The
    // honest answer is the browser's own identity, which only the extension can
    // read, so it comes up with `attach` and is quoted back here. No `revision`
    // is sent, because the contract does not carry one and a made-up build hash
    // would be quoted in every trace.
    case "Browser.getVersion":
      return {
        kind: "result",
        result: {
          protocolVersion: state.attach.browser.protocolVersion,
          product: state.attach.browser.product,
          userAgent: state.attach.browser.userAgent,
        },
      };

    // `CRBrowser.connect` sends this second, with `flatten: true`, and then
    // waits for the targets it is told about. There is no browser target to
    // turn auto-attach on for, so the relay answers for itself and announces
    // the one tab the extension attached -- which is the whole of what this
    // relay serves. A second call answers without announcing again: Playwright
    // asserts on a duplicate target id.
    case "Target.setAutoAttach":
      return {
        kind: "result",
        result: {},
        announceAttachedTarget: !state.announced,
      };

    // `CRBrowser.connect` sends this last, with no parameters, to read the
    // browser target's own info. The relay has a browser target -- its own root
    // session is one -- so it answers for that. Named with a `targetId` it
    // answers for the attached tab, and refuses any other id rather than
    // describing a tab it cannot see.
    case "Target.getTargetInfo": {
      const targetId = typeof params.targetId === "string" ? params.targetId : "";
      if (!targetId) {
        return {
          kind: "result",
          result: {
            targetInfo: {
              targetId: state.browserTargetId,
              type: "browser",
              title: "",
              url: "",
              attached: true,
              canAccessOpener: false,
            },
          },
        };
      }
      if (targetId === state.attach.targetId) {
        return { kind: "result", result: { targetInfo: attachedTargetInfo(state) } };
      }
      return {
        kind: "error",
        error: { code: CDP_INVALID_PARAMS, message: "No target found for targetId" },
      };
    }

    // Playwright's Chromium path does not send this at connect, but any CDP
    // client that enumerates before it attaches will, and the honest answer is
    // short: one tab. The person's other tabs are theirs and are never listed
    // (`private-repo/1p/plans/sidekick/sections/30-extension.md`: "`/tabs` reports that one tab, never
    // the person's others").
    case "Target.getTargets":
      return { kind: "result", result: { targetInfos: [attachedTargetInfo(state)] } };

    // `CRSession.detach()` sends this on the ROOT session with the session to
    // drop in its parameters. Naming the relay's own session ends the relay,
    // because that session is the attachment. Naming anything else is a child
    // session the extension's own auto-attach produced -- an out-of-process
    // frame or a worker -- and the tab can honestly detach its own children, so
    // it goes to the node addressed at the attached session.
    case "Target.detachFromTarget": {
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      if (sessionId === state.attach.sessionId) {
        return { kind: "detach" };
      }
      if (sessionId) {
        return { kind: "forward-to-attached-session" };
      }
      return {
        kind: "error",
        error: { code: CDP_INVALID_PARAMS, message: "Target.detachFromTarget needs a sessionId" },
      };
    }

    // `CRBrowserContext.initialize` sends this at connect for the default
    // context, asking the browser to allow downloads and put them in a
    // directory on THIS machine. A download in the person's own browser lands
    // on their computer, so that directory names nothing they have and the
    // files Playwright would then look for never appear. `deny` is the one
    // value the relay can answer truthfully, because refusing downloads is
    // exactly what it does; anything else is refused, and `connectOverCDP`
    // reports the refusal at connect rather than at the first download. Dial
    // the relay with Playwright's own `noDefaults: true` and it is never sent
    // (`CdpRelayEndpoint.playwrightConnectOptions`).
    case "Browser.setDownloadBehavior":
      if (params.behavior === "deny") {
        return { kind: "result", result: {} };
      }
      return notServed(
        "Browser.setDownloadBehavior",
        "a download in a person's own browser lands on their computer, not in this runtime's artifacts directory; " +
          "connect with { noDefaults: true } or a context with acceptDownloads: false",
      );

    // `CRBrowserContext.doGetCookies`/`addCookies`/`doClearCookies` send these
    // on the root session for the whole context. A tab session can only answer
    // for the pages it has open, so a context-wide answer would be a narrower
    // one wearing a wider name -- and on a person's own browser the wide answer
    // is their entire cookie jar, which is not something to hand an agent as a
    // side effect of `context.cookies()`.
    case "Storage.getCookies":
    case "Storage.setCookies":
    case "Storage.clearCookies":
      return notServed(
        frame.method,
        "the relay serves one tab and cannot answer for the person's whole browser profile",
      );

    // `CRBrowserContext.doGrantPermissions`/`doClearPermissions`. Permissions
    // belong to the person's own profile and to origins they chose; granting
    // one from here would move a decision they made in their own browser.
    case "Browser.grantPermissions":
    case "Browser.resetPermissions":
      return notServed(frame.method, "permissions belong to the person's own browser profile");

    // `CRBrowser.doCreateNewContext` / `CRBrowserContext.doCreateNewPage` /
    // `close` / `CRPage.bringToFront`'s browser-level twin. v1 works in the tab
    // the person attached and only there: it cannot open tabs of its own,
    // cannot close them, and has no second profile to put them in
    // (`private-repo/1p/plans/sidekick/sections/30-extension.md`, "Limits of v1").
    case "Target.createTarget":
    case "Target.closeTarget":
    case "Target.activateTarget":
    case "Target.createBrowserContext":
    case "Target.disposeBrowserContext":
      return notServed(frame.method, "the relay works in the tab the person attached and opens or closes none");

    // NOT shimmed, deliberately: `Browser.getWindowForTarget`. playwright-crx
    // answers it `{}`, and the relay does not, because Playwright only asks for
    // it on the PAGE session, only when the context has a default viewport --
    // which `connectOverCDP` never sets -- and swallows a failure when it does
    // (`CRPage._initialize`). So it is forwarded, the browser refuses it if it
    // refuses it, and nobody has to maintain a window id that means nothing.

    // `CRBrowserContext.setUserAgent` and the download-cancelling path. Both
    // would reach past the tab into the person's browser.
    case "Emulation.setUserAgentOverride":
    case "Browser.cancelDownload":
      return notServed(frame.method, "the relay does not change the person's browser outside the attached tab");

    // Playwright reaches for a raw browser session through these
    // (`browser.newBrowserCDPSession`). There is no browser session to attach.
    case "Target.attachToTarget":
    case "Target.attachToBrowserTarget":
      return notServed(frame.method, "there is no browser target behind a tab attachment");

    default:
      return notServed(
        frame.method,
        "it is addressed to the browser target, and the relay only has the tab the person attached",
      );
  }
}
