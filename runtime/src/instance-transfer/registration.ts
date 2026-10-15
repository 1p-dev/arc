import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { ROUTE_PREFIX } from "./contract.js";
type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
const slot = () =>
  resolveGlobalSingleton<{ handler?: Handler }>(Symbol.for("player-one.instance-transfer.http"), () => ({}));
export function registerInstanceTransferHandler(handler: Handler): () => void {
  const state = slot();
  if (state.handler && state.handler !== handler) {
    throw new Error("instance_transfer_already_registered");
  }
  state.handler = handler;
  return () => {
    if (state.handler === handler) {
      delete state.handler;
    }
  };
}
export async function dispatchInstanceTransfer(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (!req.url?.startsWith(ROUTE_PREFIX)) {
    return false;
  }
  const handler = slot().handler;
  if (handler) {
    return handler(req, res);
  }
  res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
  res.end('{"error":"unavailable"}');
  return true;
}
