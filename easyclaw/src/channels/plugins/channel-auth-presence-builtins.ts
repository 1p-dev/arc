import {
  registerChannelAuthPresenceProbe,
  unregisterChannelAuthPresenceProbe,
} from "./channel-auth-presence.js";
import { whatsappAuthPresenceProbe } from "./whatsapp-auth-presence.js";

export function ensureChannelAuthPresenceBuiltinsRegistered(): void {
  registerChannelAuthPresenceProbe(whatsappAuthPresenceProbe);
}

export function resetChannelAuthPresenceBuiltinsForTesting(): void {
  unregisterChannelAuthPresenceProbe(whatsappAuthPresenceProbe.id);
}
