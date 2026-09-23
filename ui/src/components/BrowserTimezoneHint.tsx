import { useEffect } from "react";

import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { browserTimeZone } from "@/lib/timezones";

/** The RPC that tells the gateway which zone this browser is in. */
const TIMEZONE_HINT_METHOD = "contacts.operator.timezoneHint.set";

/**
 * Tells the gateway, once per connection, which timezone this browser is in.
 *
 * The runtime usually runs in the cloud, so its own zone says nothing about
 * the operator's. The browser's zone is a HINT (operator, 2026-09-23): the
 * gateway remembers it and agents use it only while the operator's card has
 * no timezone of its own; it is never written to the card. Sent again on a
 * reconnect, because the gateway that answers may have restarted. Renders
 * nothing; mounted once, beside the operator identity provider.
 */
export function BrowserTimezoneHint(): null {
  const gateway = useGateway();
  const { status } = useGatewayStatus();

  useEffect(() => {
    if (status !== "connected") return;
    const timezone = browserTimeZone();
    if (!timezone) return;
    // A hint: an older runtime without the method, or a refusal, changes nothing here.
    Promise.resolve()
      .then(() => gateway.request(TIMEZONE_HINT_METHOD, { timezone }))
      .then((res) => {
        if (res && !res.ok) console.warn("[timezone-hint] the gateway did not take this browser's zone", timezone, res.error);
      })
      .catch(() => undefined);
  }, [gateway, status]);

  return null;
}
