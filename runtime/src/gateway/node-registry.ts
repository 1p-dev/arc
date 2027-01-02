import { randomUUID } from "node:crypto";
import { formatDurationCompact } from "../infra/format-time/format-duration.js";
import { clearNodeProcessStreamObservedLimit } from "../infra/node-process-streams.js";
import { resolveShownDeviceName } from "../shared/device-name.js";
import {
  chatOfNodeCall,
  logNodeCallEnded,
  logNodeCallKept,
  logNodeCallSent,
  type NodeCallFacts,
} from "./node-invoke-log.js";
import {
  askWhetherRunIsGoing,
  NODE_RUN_ASK_DELAY_MS,
  NODE_RUN_RETURN_WAIT_MS,
  RUN_GONE_MESSAGE,
  RUN_LEFT_CODE,
  RUN_LEFT_MESSAGE,
  waitingShellRunOf,
  type WaitingShellRun,
} from "./node-invoke-resume.js";
import type { GatewayWsClient } from "./server/ws-types.js";

export type NodeSession = {
  nodeId: string;
  connId: string;
  client: GatewayWsClient;
  displayName?: string;
  /**
   * What the operator called this computer, off its pairing record.
   *
   * Read once at register time and kept current by `device.pair.rename`, so the
   * standing per-computer prompt line and every live listing can answer "what is
   * this computer called" synchronously, without a store read per prompt build.
   */
  label?: string;
  platform?: string;
  version?: string;
  coreVersion?: string;
  uiVersion?: string;
  deviceFamily?: string;
  modelIdentifier?: string;
  /** The machine in one phrase, already normalized by the connect handler. */
  hardware?: string;
  /** Which physical machine, hashed; already shape-checked by the connect handler. */
  machineId?: string;
  remoteIp?: string;
  caps: string[];
  commands: string[];
  permissions?: Record<string, boolean>;
  pathEnv?: string;
  connectedAtMs: number;
};

/** A call waiting for its answer. It ends with its connection (`connId`), unless it waits for a `run`. */
type PendingInvoke = NodeCallFacts & {
  sentAt: number;
  /** A command that goes on there through a reconnect (`node-invoke-resume.ts`); `connId` then follows the computer. */
  run?: WaitingShellRun;
  resolve: (value: NodeInvokeResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Runs while the computer of a `run` is away. */
  returnTimer?: ReturnType<typeof setTimeout>;
};

export type NodeInvokeResult = {
  ok: boolean;
  payload?: unknown;
  payloadJSON?: string | null;
  error?: { code?: string; message?: string } | null;
};

export class NodeRegistry {
  private nodesById = new Map<string, NodeSession>();
  private nodesByConn = new Map<string, string>();
  private pendingInvokes = new Map<string, PendingInvoke>();
  private connectWaiters = new Map<string, Set<() => void>>();

  register(client: GatewayWsClient, opts: { remoteIp?: string | undefined; label?: string | undefined }) {
    const connect = client.connect;
    const nodeId = connect.device?.id ?? connect.client.id;
    const caps = Array.isArray(connect.caps) ? connect.caps : [];
    const commands = Array.isArray((connect as { commands?: string[] }).commands)
      ? ((connect as { commands?: string[] }).commands ?? [])
      : [];
    const permissions =
      typeof (connect as { permissions?: Record<string, boolean> }).permissions === "object"
        ? ((connect as { permissions?: Record<string, boolean> }).permissions ?? undefined)
        : undefined;
    const pathEnv =
      typeof (connect as { pathEnv?: string }).pathEnv === "string"
        ? (connect as { pathEnv?: string }).pathEnv
        : undefined;
    const session: NodeSession = {
      nodeId,
      connId: client.connId,
      client,
      displayName: connect.client.displayName,
      label: opts.label,
      platform: connect.client.platform,
      version: connect.client.version,
      coreVersion: (connect as { coreVersion?: string }).coreVersion,
      uiVersion: (connect as { uiVersion?: string }).uiVersion,
      deviceFamily: connect.client.deviceFamily,
      modelIdentifier: connect.client.modelIdentifier,
      hardware: connect.client.hardware,
      machineId: connect.client.machineId,
      remoteIp: opts.remoteIp,
      caps,
      commands,
      permissions,
      pathEnv,
      connectedAtMs: Date.now(),
    };
    // A reconnecting computer arrives on a NEW socket while its old one is
    // still half-open: the server learns the old connection is dead only when
    // the ping timeout or the RST lands, which is often long after the new
    // hello has completed. One node id therefore has two connections for a
    // window. The superseded one loses its conn mapping here, so its eventual
    // close cannot be mistaken for this session's. That close therefore ends
    // nothing, so the calls sent on the old connection end here, as they do
    // when a connection closes: an answer lost with it would otherwise be
    // waited for until the call's own timeout. A command that may be running
    // there is asked about instead (`resumeRunsOf`).
    const superseded = this.nodesById.get(nodeId);
    if (superseded && superseded.connId !== client.connId) {
      this.nodesByConn.delete(superseded.connId);
      this.connectionLost(superseded.connId);
    }
    // A new socket connection starts with fresh Sidekick caps; drop any refusal-observed limit from an earlier
    // or superseded socket whose late close will not run teardownNodeConnection.
    clearNodeProcessStreamObservedLimit(nodeId);
    this.nodesById.set(nodeId, session);
    this.nodesByConn.set(client.connId, nodeId);
    this.resumeRunsOf(session);
    const waiters = this.connectWaiters.get(nodeId);
    if (waiters) {
      this.connectWaiters.delete(nodeId);
      for (const wake of waiters) {
        wake();
      }
    }
    return session;
  }

  /**
   * Drop the session this CONNECTION registered, and only that one.
   *
   * The conn check is the whole point. Without it, the late close of a
   * superseded socket deleted `nodesById[nodeId]` -- the entry the reconnect
   * had just written -- and a computer that was sitting there connected
   * vanished from `listConnected()`. Nothing put it back until it reconnected
   * again, so `node.list` reported the live machine as `connected: false` with
   * its caps cleared, and `oc_nodes devices` called it an offline node-host
   * (live probe, 2026-09-06).
   *
   * Returns null for a connection that no longer owns its node id: the caller
   * (`teardownNodeConnection`) then leaves the live node's remote inventory,
   * subscriptions and overview watch alone, which is the same reason.
   */
  unregister(connId: string): string | null {
    const nodeId = this.nodesByConn.get(connId);
    if (!nodeId) {
      return null;
    }
    this.nodesByConn.delete(connId);
    const current = this.nodesById.get(nodeId);
    if (current && current.connId !== connId) {
      return null;
    }
    this.nodesById.delete(nodeId);
    this.connectionLost(connId);
    return nodeId;
  }

  /** End every call that waits on this connection, but keep a command's: it may be running there still. */
  private connectionLost(connId: string): void {
    for (const pending of this.pendingInvokes.values()) {
      if (pending.connId !== connId) {
        continue;
      }
      if (!pending.run) {
        this.takePending(pending.id, "disconnected")?.reject(new Error(`node disconnected (${pending.command})`));
        continue;
      }
      logNodeCallKept(pending, "disconnected");
      clearTimeout(pending.returnTimer);
      pending.returnTimer = setTimeout(
        () => this.endRun(pending.id, RUN_LEFT_CODE, RUN_LEFT_MESSAGE),
        NODE_RUN_RETURN_WAIT_MS,
      );
      pending.returnTimer.unref?.();
    }
  }

  /** The computer is on a new connection: ask it about each command still waited for from an earlier one. */
  private resumeRunsOf(session: NodeSession): void {
    for (const pending of this.pendingInvokes.values()) {
      if (!pending.run || pending.nodeId !== session.nodeId || pending.connId === session.connId) {
        continue;
      }
      clearTimeout(pending.returnTimer);
      pending.returnTimer = undefined;
      pending.connId = session.connId;
      setTimeout(() => void this.askAboutRun(pending.id, session.connId), NODE_RUN_ASK_DELAY_MS).unref?.();
    }
  }

  private async askAboutRun(id: string, connId: string): Promise<void> {
    const pending = this.pendingInvokes.get(id);
    if (!pending?.run || pending.connId !== connId) {
      return;
    }
    const answer = await askWhetherRunIsGoing(pending.run, (command, params, timeoutMs) =>
      this.invoke({ nodeId: pending.nodeId, command, params, timeoutMs, idempotencyKey: randomUUID() }),
    );
    // Answered meanwhile, or on yet another connection, which asks again.
    if (this.pendingInvokes.get(id) !== pending || pending.connId !== connId) {
      return;
    }
    if (answer === "gone") {
      this.endRun(id, "NODE_RUN_GONE", RUN_GONE_MESSAGE);
    } else {
      logNodeCallKept(pending, answer);
    }
  }

  private endRun(id: string, code: string, message: string): void {
    this.takePending(id, code)?.resolve({ ok: false, error: { code, message } });
  }

  /** Take a call off the waiting list, for the caller to settle. */
  private takePending(id: string, outcome: string): PendingInvoke | undefined {
    const pending = this.pendingInvokes.get(id);
    if (!pending) {
      return undefined;
    }
    clearTimeout(pending.timer);
    clearTimeout(pending.returnTimer);
    this.pendingInvokes.delete(id);
    logNodeCallEnded(pending, outcome, pending.sentAt);
    return pending;
  }

  /**
   * Put the operator's name on a live computer, or take it off.
   *
   * Called when a rename lands, so a computer that is connected right now is
   * renamed in the standing prompt line and in `node.list` at once rather than
   * at its next reconnect. Answers false for a computer that is not connected:
   * the pairing record is the durable home of the label, and the next connect
   * reads it from there.
   */
  setNodeLabel(nodeId: string, label: string | undefined): boolean {
    const node = this.nodesById.get(nodeId);
    if (!node) {
      return false;
    }
    node.label = label;
    return true;
  }

  listConnected(): NodeSession[] {
    return [...this.nodesById.values()];
  }

  /**
   * The session this CONNECTION owns, or undefined when it owns none.
   *
   * The same ownership test `unregister` applies, exposed so a caller can read
   * a closing connection's facts -- the computer's name and the mode it was in
   * -- BEFORE the entry is dropped. A superseded connection owns nothing, so
   * this answers undefined for exactly the closes that must announce nothing
   * about a computer which is still sitting there connected.
   */
  sessionForConnection(connId: string): NodeSession | undefined {
    const nodeId = this.nodesByConn.get(connId);
    if (!nodeId) {
      return undefined;
    }
    const current = this.nodesById.get(nodeId);
    return current && current.connId === connId ? current : undefined;
  }

  get(nodeId: string): NodeSession | undefined {
    return this.nodesById.get(nodeId);
  }

  /**
   * Wait for `nodeId` to register a live connection, up to `timeoutMs` (or until `signal` aborts).
   * Resolves `true` immediately when the node is already connected or as soon as `register` runs
   * for `nodeId`, and `false` on timeout or abort. Event-driven: no polling loop and no scan.
   */
  waitForNode(nodeId: string, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<boolean> {
    if (this.nodesById.has(nodeId)) {
      return Promise.resolve(true);
    }
    if (opts.timeoutMs <= 0 || opts.signal?.aborted) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let waiters = this.connectWaiters.get(nodeId);
      if (!waiters) {
        waiters = new Set();
        this.connectWaiters.set(nodeId, waiters);
      }
      const finish = (connected: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        const current = this.connectWaiters.get(nodeId);
        if (current) {
          current.delete(onConnected);
          if (current.size === 0) {
            this.connectWaiters.delete(nodeId);
          }
        }
        resolve(connected);
      };
      const onConnected = () => finish(true);
      const onAbort = () => finish(false);
      waiters.add(onConnected);
      const timer = setTimeout(() => finish(this.nodesById.has(nodeId)), opts.timeoutMs);
      timer.unref?.();
      opts.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Replace a live node's declared capabilities.
   *
   * The connect frame is closed to extra fields and there is no metadata
   * method, so a Sidekick computer reports its access mode as a capability
   * (`sidekick.mode:<mode>`). A mode change while connected would otherwise leave
   * `node.list` and the exec tool reading the mode the computer had at connect
   * time, which is the one fact they must not be stale about.
   */
  updateCaps(nodeId: string, update: (caps: string[]) => string[]): boolean {
    const node = this.nodesById.get(nodeId);
    if (!node) {
      return false;
    }
    node.caps = [...update(node.caps ?? [])];
    return true;
  }

  async invoke(params: {
    nodeId: string;
    command: string;
    params?: unknown;
    timeoutMs?: number;
    idempotencyKey?: string;
  }): Promise<NodeInvokeResult> {
    const node = this.nodesById.get(params.nodeId);
    if (!node) {
      return {
        ok: false,
        error: { code: "NOT_CONNECTED", message: "node not connected" },
      };
    }
    const requestId = randomUUID();
    const payload = {
      id: requestId,
      nodeId: params.nodeId,
      command: params.command,
      paramsJSON: "params" in params && params.params !== undefined ? JSON.stringify(params.params) : null,
      timeoutMs: params.timeoutMs,
      idempotencyKey: params.idempotencyKey,
    };
    const chat = chatOfNodeCall(params.params);
    const call: NodeCallFacts = {
      id: requestId,
      nodeId: params.nodeId,
      connId: node.connId,
      command: params.command,
      ...(chat ? { chat } : {}),
    };
    const sentAt = Date.now();
    const ok = this.sendEventToSession(node, "node.invoke.request", payload);
    logNodeCallSent(call);
    if (!ok) {
      logNodeCallEnded(call, "UNAVAILABLE", sentAt);
      return {
        ok: false,
        error: { code: "UNAVAILABLE", message: "failed to send invoke to node" },
      };
    }
    const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : 30_000;
    const computer = resolveShownDeviceName(node) ?? params.nodeId;
    const waited = formatDurationCompact(timeoutMs) ?? `${timeoutMs}ms`;
    return await new Promise<NodeInvokeResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.takePending(requestId, "TIMEOUT")?.resolve({
          ok: false,
          error: {
            code: "TIMEOUT",
            message:
              `${computer} did not answer within ${waited}. ` +
              `It may be asleep, offline, or busy; check ${computer} before sending again.`,
          },
        });
      }, timeoutMs);
      const run = waitingShellRunOf(params.command, params.params);
      this.pendingInvokes.set(requestId, {
        ...call,
        sentAt,
        ...(run ? { run } : {}),
        resolve,
        reject,
        timer,
      });
    });
  }

  handleInvokeResult(params: {
    id: string;
    nodeId: string;
    ok: boolean;
    payload?: unknown;
    payloadJSON?: string | null;
    error?: { code?: string; message?: string } | null;
  }): boolean {
    const pending = this.pendingInvokes.get(params.id);
    if (!pending) {
      return false;
    }
    if (pending.nodeId !== params.nodeId) {
      return false;
    }
    this.takePending(params.id, params.ok ? "ok" : (params.error?.code ?? "error"))?.resolve({
      ok: params.ok,
      payload: params.payload,
      payloadJSON: params.payloadJSON ?? null,
      error: params.error ?? null,
    });
    return true;
  }

  sendEvent(nodeId: string, event: string, payload?: unknown): boolean {
    const node = this.nodesById.get(nodeId);
    if (!node) {
      return false;
    }
    return this.sendEventToSession(node, event, payload);
  }

  private sendEventInternal(node: NodeSession, event: string, payload: unknown): boolean {
    try {
      node.client.socket.send(
        JSON.stringify({
          type: "event",
          event,
          payload,
        }),
      );
      return true;
    } catch {
      return false;
    }
  }

  private sendEventToSession(node: NodeSession, event: string, payload: unknown): boolean {
    return this.sendEventInternal(node, event, payload);
  }
}
