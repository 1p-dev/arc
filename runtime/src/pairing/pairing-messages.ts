import type { PairingChannel } from "./pairing-store.js";

export function buildPairingReply(params: { channel: PairingChannel; idLine: string; code: string }): string {
  const { idLine, code } = params;
  return [
    "Player One: access is not configured.",
    "",
    idLine,
    "",
    `Pairing code: ${code}`,
    "",
    "Give this code to the Player One owner so they can approve it in Player One.",
  ].join("\n");
}
