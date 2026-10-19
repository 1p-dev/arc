import type { BaseProbeResult } from "player-one/plugin-sdk/channel-contract";
import { withTimeout } from "player-one/plugin-sdk/text-runtime";
import { createSlackWebClient } from "./client.js";

export type SlackProbe = BaseProbeResult & {
  status?: number | null;
  elapsedMs?: number | null;
  bot?: { id?: string; botId?: string; name?: string };
  team?: { id?: string; name?: string };
  apiAppId?: string;
};

export async function probeSlack(token: string, timeoutMs = 2500): Promise<SlackProbe> {
  const client = createSlackWebClient(token);
  const start = Date.now();
  try {
    const result = await withTimeout(() => client.auth.test(), { timeoutMs, label: "Slack auth.test" });
    if (!result.ok) {
      return {
        ok: false,
        status: 200,
        error: result.error ?? "unknown",
        elapsedMs: Date.now() - start,
      };
    }
    return {
      ok: true,
      status: 200,
      elapsedMs: Date.now() - start,
      bot: { id: result.user_id, botId: result.bot_id, name: result.user },
      team: { id: result.team_id, name: result.team },
      apiAppId: (result as { api_app_id?: string }).api_app_id,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = typeof (err as { status?: number }).status === "number" ? (err as { status?: number }).status : null;
    return {
      ok: false,
      status,
      error: message,
      elapsedMs: Date.now() - start,
    };
  }
}
