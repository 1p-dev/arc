import type { PairingChannel } from "./pairing-store.js";

export function buildPairingReply(params: {
  channel: PairingChannel;
  idLine: string;
  code: string;
}): string {
  const { idLine, code } = params;
  return [
    "Easy: access is not configured.",
    "",
    idLine,
    "",
    `Pairing code: ${code}`,
    "",
    "Give this code to the Easy owner so they can approve it in Easy.",
  ].join("\n");
}
