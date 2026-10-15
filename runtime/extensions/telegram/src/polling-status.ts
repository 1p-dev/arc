import type { ChannelAccountSnapshot } from "player-one/plugin-sdk/channel-contract";
import {
  createConnectedChannelStatusPatch,
  createTransportActivityStatusPatch,
} from "player-one/plugin-sdk/gateway-runtime";

export type TelegramPollingStatusSink = (patch: Omit<ChannelAccountSnapshot, "accountId">) => void;

export function createTelegramPollingStatusPublisher(setStatus?: TelegramPollingStatusSink) {
  return {
    notePollingStart: () => {
      setStatus?.({
        mode: "polling",
        connected: false,
        lastConnectedAt: null,
        lastEventAt: null,
        lastTransportActivityAt: null,
      });
    },
    notePollSuccess: (at: number = Date.now()) => {
      setStatus?.({
        mode: "polling",
        ...createConnectedChannelStatusPatch(at),
        ...createTransportActivityStatusPatch(at),
        lastError: null,
      });
    },
    notePollingStop: () => {
      setStatus?.({ mode: "polling", connected: false });
    },
  };
}
