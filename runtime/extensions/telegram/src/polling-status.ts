import type { ChannelAccountSnapshot } from "easy/plugin-sdk/channel-contract";
import {
  createConnectedChannelStatusPatch,
  createTransportActivityStatusPatch,
} from "easy/plugin-sdk/gateway-runtime";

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
