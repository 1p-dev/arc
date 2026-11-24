import {
  currentWindowStartedAtMs,
  lastClosedWindow,
  QUEUE_REPORT_WINDOW_MS,
  recentLoopBlocks,
} from "../../infra/queue-metrics-report.js";
import { readQueueWindows } from "../../infra/queue-metrics.js";
import { readWsWindows } from "../../infra/ws-metrics.js";
import { snapshotCommandLanes } from "../../process/command-queue.js";
import { getTurnBudgetSnapshot, summariseTurnBudget } from "../../process/turn-budget.js";
import type { GatewayRequestHandlers } from "./types.js";

// system.queues.status: the central queues, the websocket and the recent
// event-loop blocks, as the gateway measures them always (infra/queue-metrics.ts,
// infra/ws-metrics.ts). READ scoped: counts, timings, lane names and ids, never
// message content. The Manage -> System page's Queues card polls it. `turns`
// is the one turn limit: how full it is and how many wait, operator first.
export const systemQueuesHandlers: GatewayRequestHandlers = {
  "system.queues.status": ({ respond }) => {
    const nowMs = Date.now();
    respond(
      true,
      {
        nowMs,
        windowMs: QUEUE_REPORT_WINDOW_MS,
        current: {
          startedAtMs: currentWindowStartedAtMs(),
          queues: readQueueWindows(),
          ws: readWsWindows(),
        },
        last: lastClosedWindow(),
        lanes: snapshotCommandLanes(20, nowMs),
        turns: summariseTurnBudget(getTurnBudgetSnapshot()),
        blocks: recentLoopBlocks(),
      },
      undefined,
    );
  },
};
