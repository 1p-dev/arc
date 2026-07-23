import type { IncomingMessage } from "node:http";

function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

export function isDirectLoopbackVaultImport(req: IncomingMessage): boolean {
  const loopbackRemote = isLoopbackAddress(req.socket.remoteAddress);
  const loopbackLocal = isLoopbackAddress(req.socket.localAddress);
  const host = req.headers.host?.trim().toLowerCase() ?? "";
  const loopbackHost =
    typeof req.socket.localPort === "number" && host === `127.0.0.1:${req.socket.localPort}`;
  const forwarded = [
    "forwarded",
    "via",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-real-ip",
  ].some((name) => req.headers[name] !== undefined);
  return (
    loopbackRemote &&
    loopbackLocal &&
    loopbackHost &&
    !forwarded &&
    req.headers.origin === undefined
  );
}
