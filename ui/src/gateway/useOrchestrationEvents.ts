import { useEffect } from "react";
import { useGateway } from "./hooks";
import { getOrchestrationEventStream, type OrchestrationEvent } from "./orchestrationEvents";

export function useOrchestrationEvents(handler: (event: OrchestrationEvent) => void): void {
  const gateway = useGateway();

  useEffect(() => {
    const stream = getOrchestrationEventStream(gateway);
    return stream.subscribe(handler);
  }, [gateway, handler]);
}
