import { getStatusSummary } from "../../commands/status.js";
import { isPlatformCallerClient, redactHealthSummaryForPlatformCaller } from "../platform-caller.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { HEALTH_REFRESH_INTERVAL_MS } from "../server-constants.js";
import { formatError } from "../server-utils.js";
import { formatForLog } from "../ws-log.js";
import type { GatewayRequestHandlers } from "./types.js";

const ADMIN_SCOPE = "operator.admin";

export const healthHandlers: GatewayRequestHandlers = {
  health: async ({ respond, context, params, client }) => {
    const { getHealthCache, refreshHealthSnapshot, logHealth } = context;
    const isSoftware = isPlatformCallerClient(client);
    const wantsProbe = params?.probe === true;
    const now = Date.now();
    const cached = getHealthCache();
    // The cache is current while the channel health check is keeping it warm,
    // so it is served for one period of that job. Waiting sooner is not free:
    // every connect starts a probed refresh, a call that waits joins it, and a
    // new connection's `health` call would then sit through every channel probe.
    if (!wantsProbe && cached && now - cached.ts < HEALTH_REFRESH_INTERVAL_MS) {
      respond(true, isSoftware ? redactHealthSummaryForPlatformCaller(cached) : cached, undefined, { cached: true });
      void refreshHealthSnapshot({ probe: false }).catch((err) =>
        logHealth.error(`background health refresh failed: ${formatError(err)}`),
      );
      return;
    }
    try {
      const snap = await refreshHealthSnapshot({ probe: wantsProbe });
      respond(true, isSoftware ? redactHealthSummaryForPlatformCaller(snap) : snap, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
    }
  },
  status: async ({ respond, client }) => {
    const scopes = Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [];
    const status = await getStatusSummary({
      includeSensitive: scopes.includes(ADMIN_SCOPE),
    });
    respond(true, status, undefined);
  },
};
