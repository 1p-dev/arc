import WebSocket from "ws";
import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { rawDataToString } from "../infra/ws.js";
import { openCdpWebSocket } from "./cdp.helpers.js";
import { getChromeWebSocketUrl } from "./chrome.js";

const LAST_PAGE_CONFIRM_DEBOUNCE_MS = 25;

type CdpResponse = {
  id?: unknown;
  result?: unknown;
  error?: { message?: unknown };
  method?: unknown;
  params?: unknown;
};

type TargetInfo = {
  targetId?: unknown;
  type?: unknown;
};

type PendingCommand = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

export type VisualBrowserPageWatcher = {
  dispose: () => void;
};

export async function startVisualBrowserPageWatcher(params: {
  cdpUrl: string;
  ssrfPolicy?: SsrFPolicy;
  onLastPageClosed: () => void | Promise<void>;
}): Promise<VisualBrowserPageWatcher> {
  const wsUrl = await getChromeWebSocketUrl(params.cdpUrl, undefined, params.ssrfPolicy);
  if (!wsUrl) {
    throw new Error("Browser CDP endpoint did not provide a WebSocket URL");
  }

  const ws = openCdpWebSocket(wsUrl);
  const pendingCommands = new Map<number, PendingCommand>();
  const pageTargetIds = new Set<string>();
  let nextCommandId = 1;
  let initialized = false;
  let checkRequestedDuringInitialization = false;
  let checkInFlight = false;
  let checkAgain = false;
  let emptyStateNotified = false;
  let inactive = false;
  let disposed = false;
  let confirmTimer: ReturnType<typeof setTimeout> | undefined;

  const rejectPendingCommands = (error: Error) => {
    for (const command of pendingCommands.values()) {
      command.reject(error);
    }
    pendingCommands.clear();
  };

  const deactivate = (error: Error) => {
    if (inactive) {
      return;
    }
    inactive = true;
    if (confirmTimer) {
      clearTimeout(confirmTimer);
      confirmTimer = undefined;
    }
    rejectPendingCommands(error);
  };

  const send = (method: string, commandParams: Record<string, unknown> = {}) => {
    if (inactive || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP socket is not open"));
    }
    const id = nextCommandId++;
    return new Promise<unknown>((resolve, reject) => {
      pendingCommands.set(id, { resolve, reject });
      try {
        ws.send(JSON.stringify({ id, method, params: commandParams }), (error) => {
          if (!error) {
            return;
          }
          const pending = pendingCommands.get(id);
          if (!pending) {
            return;
          }
          pendingCommands.delete(id);
          pending.reject(error);
        });
      } catch (error) {
        pendingCommands.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  const replacePageTargets = (targetInfos: unknown) => {
    const nextPageTargetIds = new Set<string>();
    if (Array.isArray(targetInfos)) {
      for (const value of targetInfos) {
        const info = value as TargetInfo;
        if (info.type === "page" && typeof info.targetId === "string") {
          nextPageTargetIds.add(info.targetId);
        }
      }
    }
    pageTargetIds.clear();
    for (const targetId of nextPageTargetIds) {
      pageTargetIds.add(targetId);
    }
    if (pageTargetIds.size > 0) {
      emptyStateNotified = false;
    }
  };

  const readTargetInfos = (result: unknown): unknown => {
    if (!result || typeof result !== "object") {
      return undefined;
    }
    return (result as { targetInfos?: unknown }).targetInfos;
  };

  const confirmLastPageClosed = async () => {
    confirmTimer = undefined;
    if (disposed || inactive) {
      return;
    }
    if (checkInFlight) {
      checkAgain = true;
      return;
    }

    checkInFlight = true;
    try {
      const result = await send("Target.getTargets");
      if (disposed || inactive) {
        return;
      }
      replacePageTargets(readTargetInfos(result));
      if (pageTargetIds.size === 0 && !emptyStateNotified) {
        emptyStateNotified = true;
        await params.onLastPageClosed();
      }
    } catch {
      // The browser lifecycle owns socket failures and callback errors.
    } finally {
      checkInFlight = false;
      if (checkAgain && !disposed && !inactive) {
        checkAgain = false;
        confirmTimer = setTimeout(
          () => void confirmLastPageClosed(),
          LAST_PAGE_CONFIRM_DEBOUNCE_MS,
        );
        confirmTimer.unref?.();
      }
    }
  };

  const requestLastPageConfirmation = () => {
    if (!initialized) {
      checkRequestedDuringInitialization = true;
      return;
    }
    if (disposed || inactive) {
      return;
    }
    if (checkInFlight) {
      checkAgain = true;
      return;
    }
    if (confirmTimer) {
      clearTimeout(confirmTimer);
    }
    confirmTimer = setTimeout(() => void confirmLastPageClosed(), LAST_PAGE_CONFIRM_DEBOUNCE_MS);
    confirmTimer.unref?.();
  };

  const updateTarget = (targetInfo: unknown) => {
    if (!targetInfo || typeof targetInfo !== "object") {
      return;
    }
    const info = targetInfo as TargetInfo;
    if (typeof info.targetId !== "string") {
      return;
    }
    if (info.type === "page") {
      pageTargetIds.add(info.targetId);
      emptyStateNotified = false;
    } else {
      pageTargetIds.delete(info.targetId);
    }
  };

  const onMessage = (data: WebSocket.RawData) => {
    let message: CdpResponse;
    try {
      message = JSON.parse(rawDataToString(data)) as CdpResponse;
    } catch {
      return;
    }

    if (typeof message.id === "number") {
      const pending = pendingCommands.get(message.id);
      if (!pending) {
        return;
      }
      pendingCommands.delete(message.id);
      if (message.error) {
        const detail =
          typeof message.error.message === "string" ? message.error.message : "CDP command failed";
        pending.reject(new Error(detail));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (!message.params || typeof message.params !== "object") {
      return;
    }
    const eventParams = message.params as {
      targetId?: unknown;
      targetInfo?: unknown;
    };
    if (
      message.method === "Target.targetCreated" ||
      message.method === "Target.targetInfoChanged"
    ) {
      updateTarget(eventParams.targetInfo);
      return;
    }
    if (
      message.method === "Target.targetDestroyed" &&
      typeof eventParams.targetId === "string" &&
      pageTargetIds.delete(eventParams.targetId)
    ) {
      requestLastPageConfirmation();
    }
  };

  ws.on("message", onMessage);
  ws.on("error", () => deactivate(new Error("CDP socket error")));
  ws.on("close", () => deactivate(new Error("CDP socket closed")));

  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    deactivate(new Error("CDP page watcher disposed"));
    try {
      ws.close();
    } catch {
      // Ignore close races; disposal is best-effort and idempotent.
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        ws.off("open", onOpen);
        ws.off("error", onError);
        ws.off("close", onClose);
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onClose = () => {
        cleanup();
        reject(new Error("CDP socket closed before opening"));
      };
      ws.once("open", onOpen);
      ws.once("error", onError);
      ws.once("close", onClose);
    });

    await send("Target.setDiscoverTargets", { discover: true });
    const initialTargets = await send("Target.getTargets");
    replacePageTargets(readTargetInfos(initialTargets));
    initialized = true;
    if (checkRequestedDuringInitialization) {
      requestLastPageConfirmation();
    }
  } catch (error) {
    dispose();
    throw error;
  }

  return { dispose };
}
