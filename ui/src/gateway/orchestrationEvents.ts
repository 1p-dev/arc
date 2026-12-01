import type { GatewayClient } from "./client";

/**
 * Every event type the UI can act on, and the exact filter sent to the poll.
 *
 * The array is the single source of truth and the union is derived from it, so
 * the two cannot drift. That matters because this list is now a *filter*: the
 * tail previously returned every domain event type and each subscriber ignored
 * what it did not want, so an omission here silently starves a consumer rather
 * than failing. Deriving the union means a handler cannot compare against a type
 * that is absent from the filter and still typecheck, and a new consumer must
 * add its type here to use it at all — which widens the filter automatically.
 */
export const ORCHESTRATION_EVENT_TYPES = [
  "job.updated",
  "job.deleted",
  "tasks.updated",
  "runs.updated",
  "mailbox.updated",
  "activity.updated",
  "workspace.updated",
  "workspace.deleted",
  "workspace.files.updated",
  "session_index.updated",
  "session_index.read",
  "session_index.read_scope",
  "chat.compaction.start",
  "chat.compaction.end",
  "chat.reply.stuck",
  "chat.reply.stuck.cleared",
  "skills.updated",
  "agents.updated",
  "flow.run.updated",
  "flow.run.cancelled",
  "memory_systems.updated",
  "projects.updated",
  "context_connections.updated",
] as const;

export type OrchestrationEventType = (typeof ORCHESTRATION_EVENT_TYPES)[number];

export type OrchestrationEvent = {
  seq: number;
  type: OrchestrationEventType;
  scopeKey: string;
  entityType: string;
  entityId: string;
  createdAt: string;
  jobId?: string;
  workspaceId?: string;
  taskId?: string;
  runId?: string;
  payload?: Record<string, unknown>;
};

type Handler = (event: OrchestrationEvent) => void;

const POLL_INTERVAL_MS = 2_500;
const RETRY_INTERVAL_MS = 5_000;
const MAX_BATCH = 200;

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

class OrchestrationEventStream {
  private readonly handlers = new Set<Handler>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private statusUnsub: (() => void) | null = null;
  private listeningVisibility = false;
  private running = false;
  private generation = 0;
  private cursor: number | null = null;

  constructor(private readonly gateway: GatewayClient) {}

  private readonly onVisibilityChange = () => {
    if (isDocumentVisible()) {
      void this.ensurePolling();
      return;
    }
    this.pause();
  };

  subscribe(handler: Handler): () => void {
    this.handlers.add(handler);
    if (!this.statusUnsub) {
      this.statusUnsub = this.gateway.onStatus((status) => {
        if (status === "connected") {
          void this.ensurePolling();
          return;
        }
        this.pause();
        this.cursor = null;
      });
    }
    if (typeof document !== "undefined" && !this.listeningVisibility) {
      document.addEventListener("visibilitychange", this.onVisibilityChange);
      this.listeningVisibility = true;
    }
    void this.ensurePolling();
    return () => {
      this.handlers.delete(handler);
      if (this.handlers.size === 0) {
        this.stop();
      }
    };
  }

  private pause(): void {
    this.running = false;
    this.generation += 1;
    this.clearTimer();
  }

  private stop(): void {
    this.pause();
    this.cursor = null;
    if (this.statusUnsub) {
      this.statusUnsub();
      this.statusUnsub = null;
    }
    if (typeof document !== "undefined" && this.listeningVisibility) {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
      this.listeningVisibility = false;
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async ensurePolling(): Promise<void> {
    if (
      this.running ||
      this.handlers.size === 0 ||
      this.gateway.status !== "connected" ||
      !isDocumentVisible()
    ) {
      return;
    }
    this.running = true;
    const gen = ++this.generation;

    if (this.cursor === null) {
      const cursor = await this.loadCurrentCursor();
      if (gen !== this.generation || !this.running || this.gateway.status !== "connected" || !isDocumentVisible()) {
        if (gen === this.generation) this.running = false;
        return;
      }
      this.cursor = cursor;
    }

    void this.poll(gen);
  }

  private async loadCurrentCursor(): Promise<number> {
    try {
      const res = await this.gateway.request("orchestration.events.cursor");
      if (!res.ok || !res.payload) return 0;
      const payload = res.payload as { cursor?: number };
      return typeof payload.cursor === "number" ? payload.cursor : 0;
    } catch {
      return 0;
    }
  }

  private async poll(gen: number): Promise<void> {
    if (gen !== this.generation || !this.running || this.gateway.status !== "connected" || !isDocumentVisible()) {
      if (gen === this.generation) this.running = false;
      return;
    }

    try {
      const res = await this.gateway.request("orchestration.events.since", {
        cursor: this.cursor ?? 0,
        limit: MAX_BATCH,
        // Without this the tail ships every domain event type on the bus and the
        // client discards most of them, so unrelated traffic both crosses the
        // wire and consumes the 200-row batch that real updates need.
        types: [...ORCHESTRATION_EVENT_TYPES],
      });

      if (gen !== this.generation || !this.running || this.gateway.status !== "connected" || !isDocumentVisible()) {
        if (gen === this.generation) this.running = false;
        return;
      }

      if (!res.ok || !res.payload) {
        this.schedule(gen, RETRY_INTERVAL_MS);
        return;
      }

      const payload = res.payload as { events?: OrchestrationEvent[]; nextCursor?: number };
      const events = Array.isArray(payload.events) ? payload.events : [];
      if (typeof payload.nextCursor === "number") {
        this.cursor = payload.nextCursor;
      }

      if (events.length > 0) {
        for (const event of events) {
          for (const handler of this.handlers) {
            handler(event);
          }
        }
      }

      this.schedule(gen, events.length >= MAX_BATCH ? 500 : POLL_INTERVAL_MS);
    } catch {
      this.schedule(gen, RETRY_INTERVAL_MS);
    }
  }

  private schedule(gen: number, delayMs: number): void {
    if (gen !== this.generation || !this.running || !isDocumentVisible()) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      void this.poll(gen);
    }, delayMs);
  }
}

const streams = new WeakMap<GatewayClient, OrchestrationEventStream>();

export function getOrchestrationEventStream(gateway: GatewayClient): OrchestrationEventStream {
  let stream = streams.get(gateway);
  if (!stream) {
    stream = new OrchestrationEventStream(gateway);
    streams.set(gateway, stream);
  }
  return stream;
}
