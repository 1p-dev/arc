/**
 * The adapter processes Arc's client holds. A harness whose adapter serves many sessions (`acp.process: "shared"`)
 * has one process per pool key: harness, route (Arc's endpoint or its own sign-in), settings home, machine and reach
 * (plan `harness-agents`, part 4; the account is picked per session, so it is not part of the key). Any other harness's
 * session has a process of its own, which the pool opens and leaves to the session.
 *
 * A shared process with no session left is stopped after a short wait, so a session closed and opened again at once
 * (a reset, a retry with a fresh handle) does not pay the adapter's start twice.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { harnessClientCapabilities } from "./client-capabilities.js";
import { HarnessConnection } from "./connection.js";
import type { AcpLaunch, AcpTransport } from "./transport.js";

/** How long a shared adapter with no session left keeps running. */
export const SHARED_ADAPTER_IDLE_MS = 60_000;

type Entry = {
  connection: Promise<HarnessConnection>;
  /** The connection once it opened, so a release of an older, replaced one is told apart. */
  resolved?: HarnessConnection;
  sessions: number;
  idleTimer?: ReturnType<typeof setTimeout>;
};

export class HarnessConnectionPool {
  private readonly shared = new Map<string, Entry>();
  private readonly own = new Set<HarnessConnection>();

  constructor(
    private readonly deps: {
      transport: AcpTransport;
      idleMs?: number;
      open?: typeof HarnessConnection.open;
    },
  ) {}

  /**
   * A connection for one session: the live shared one for `poolKey`, opened when there is none, or one of its own.
   * `transport` is the session's machine's (a paired computer's); none means this instance's.
   */
  async connect(params: {
    definition: HarnessDefinition;
    poolKey?: string;
    launch: AcpLaunch;
    transport?: AcpTransport;
  }): Promise<HarnessConnection> {
    const open = this.deps.open ?? HarnessConnection.open.bind(HarnessConnection);
    const transport = params.transport ?? this.deps.transport;
    if (!params.poolKey) {
      const connection = await open({
        transport,
        launch: params.launch,
        label: params.definition.id,
        clientCapabilities: harnessClientCapabilities(params.definition),
      });
      this.own.add(connection);
      return connection;
    }
    const existing = this.shared.get(params.poolKey);
    if (existing) {
      const connection = await existing.connection.catch(() => undefined);
      if (connection?.alive && this.shared.get(params.poolKey) === existing) {
        existing.sessions += 1;
        clearTimeout(existing.idleTimer);
        return connection;
      }
      if (this.shared.get(params.poolKey) === existing) {
        this.shared.delete(params.poolKey);
      }
    }
    const entry: Entry = {
      connection: open({
        transport,
        launch: params.launch,
        label: params.definition.id,
        clientCapabilities: harnessClientCapabilities(params.definition),
      }),
      sessions: 1,
    };
    this.shared.set(params.poolKey, entry);
    try {
      entry.resolved = await entry.connection;
      return entry.resolved;
    } catch (error) {
      if (this.shared.get(params.poolKey) === entry) {
        this.shared.delete(params.poolKey);
      }
      throw error;
    }
  }

  /** A session left `connection`; a shared one with none left is stopped after the idle wait. */
  release(connection: HarnessConnection, poolKey: string | undefined): void {
    if (!poolKey) {
      this.own.delete(connection);
      return;
    }
    const entry = this.shared.get(poolKey);
    if (!entry || entry.resolved !== connection) {
      return;
    }
    entry.sessions = Math.max(0, entry.sessions - 1);
    if (entry.sessions > 0) {
      return;
    }
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (this.shared.get(poolKey) === entry && entry.sessions === 0) {
        this.shared.delete(poolKey);
        void connection.stop();
      }
    }, this.deps.idleMs ?? SHARED_ADAPTER_IDLE_MS);
    entry.idleTimer.unref?.();
  }

  /** How many adapter processes are held, for the doctor. */
  get size(): number {
    return this.shared.size + this.own.size;
  }

  /** Stops every adapter process: the gateway is stopping. */
  async stopAll(): Promise<void> {
    const shared = [...this.shared.values()];
    this.shared.clear();
    const own = [...this.own];
    this.own.clear();
    await Promise.all([
      ...shared.map(async (entry) => {
        clearTimeout(entry.idleTimer);
        await (await entry.connection.catch(() => undefined))?.stop();
      }),
      ...own.map((connection) => connection.stop()),
    ]);
  }
}
