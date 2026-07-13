import type { GatewayClient } from "../gateway/client";
import type { ConnectionStatus } from "../gateway/types";

// ---------------------------------------------------------------------------
// Event types emitted by any ResourceMonitor
// ---------------------------------------------------------------------------

export type MonitorEventMap<T> = {
  change: (data: T) => void;
  error: (err: string) => void;
};

type MonitorEvent = keyof MonitorEventMap<unknown>;

// ---------------------------------------------------------------------------
// ResourceMonitor<T>
// ---------------------------------------------------------------------------

export abstract class ResourceMonitor<T> {
  // -- readable state -------------------------------------------------------

  private _data: T | null = null;
  private _loading = false;
  private _error: string | null = null;

  get data(): T | null { return this._data; }
  get loading(): boolean { return this._loading; }
  get error(): string | null { return this._error; }

  // -- internal state -------------------------------------------------------

  private gateway: GatewayClient | null = null;
  private statusUnsub: (() => void) | null = null;
  private eventUnsubs: Array<() => void> = [];
  private subs = new Map<MonitorEvent, Set<(arg: unknown) => void>>();

  // -- subclass contract ----------------------------------------------------

  /** Fetch the full resource state from the gateway. */
  protected abstract fetchData(gw: GatewayClient): Promise<T>;

  /** Gateway event names this monitor subscribes to. */
  protected abstract eventNames(): string[];

  /**
   * Apply an incoming gateway event to the current state.
   * Return the new state, or `null` to signal "no change".
   */
  protected abstract applyEvent(
    current: T | null,
    event: string,
    payload: unknown,
  ): T | null;

  /**
   * Runs after a successful fetch has been published. Subclasses can use this
   * for best-effort enrichment that must not hold up the primary state.
   */
  protected onDataLoaded(_data: T, _previous: T | null, _gw: GatewayClient): void {}

  /** Publish a derived update from asynchronous, best-effort enrichment. */
  protected updateData(update: (current: T) => T): void {
    if (this._data === null) return;
    this.setData(update(this._data));
  }

  // -- lifecycle ------------------------------------------------------------

  start(gateway: GatewayClient): void {
    this.stop();
    this.gateway = gateway;

    this.statusUnsub = gateway.onStatus((status) => {
      this.handleStatus(status);
    });

    // If already connected, bootstrap immediately
    if (gateway.status === "connected") {
      this.bootstrap(gateway);
    }
  }

  stop(): void {
    this.teardownEvents();
    if (this.statusUnsub) {
      this.statusUnsub();
      this.statusUnsub = null;
    }
    this.gateway = null;
    this._data = null;
    this._loading = false;
    this._error = null;
  }

  async refresh(): Promise<void> {
    if (this.gateway?.status === "connected") {
      await this.load(this.gateway);
    }
  }

  // -- event subscriptions --------------------------------------------------

  on<E extends keyof MonitorEventMap<T>>(
    event: E,
    handler: MonitorEventMap<T>[E],
  ): () => void {
    let set = this.subs.get(event as MonitorEvent);
    if (!set) {
      set = new Set();
      this.subs.set(event as MonitorEvent, set);
    }
    set.add(handler as (arg: unknown) => void);
    return () => { set!.delete(handler as (arg: unknown) => void); };
  }

  // -- internal: status handling --------------------------------------------

  private handleStatus(status: ConnectionStatus): void {
    if (status === "connected" && this.gateway) {
      this.bootstrap(this.gateway);
    } else if (status === "disconnected" || status === "error") {
      this.teardownEvents();
      this._data = null;
      this._loading = false;
      this._error = status === "error" ? "Disconnected" : null;
    }
  }

  private bootstrap(gw: GatewayClient): void {
    // Clean up any previous event subscriptions (e.g. from a prior connection)
    this.teardownEvents();

    // Subscribe to gateway events
    for (const name of this.eventNames()) {
      const unsub = gw.on(name, (payload) => {
        const next = this.applyEvent(this._data, name, payload);
        if (next !== null) {
          this.setData(next);
        }
      });
      this.eventUnsubs.push(unsub);
    }

    // Fetch initial state
    void this.load(gw);
  }

  private teardownEvents(): void {
    for (const unsub of this.eventUnsubs) unsub();
    this.eventUnsubs = [];
  }

  private async load(gw: GatewayClient): Promise<void> {
    this._loading = true;
    this._error = null;
    try {
      const data = await this.fetchData(gw);
      const previous = this._data;
      this.setData(data);
      this.onDataLoaded(data, previous, gw);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this._error = message;
      this._loading = false;
      this.emit("error", message);
    }
  }

  // -- internal: state + dispatch -------------------------------------------

  private setData(data: T): void {
    this._data = data;
    this._loading = false;
    this._error = null;
    this.emit("change", data);
  }

  private emit<E extends keyof MonitorEventMap<T>>(
    event: E,
    arg: Parameters<MonitorEventMap<T>[E]>[0],
  ): void {
    const handlers = this.subs.get(event as MonitorEvent);
    if (!handlers) return;
    for (const handler of handlers) {
      try { handler(arg); } catch { /* subscriber error */ }
    }
  }
}
