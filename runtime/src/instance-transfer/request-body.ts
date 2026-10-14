import type { IncomingMessage } from "node:http";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { LIMITS, TransferError } from "./contract.js";
import { readJsonBytes } from "./validation.js";

const reads = resolveGlobalSingleton(Symbol.for("player-one.instance-transfer.pre-auth-reads"), () => ({ active: 0 }));
/** A signature needs the body, but unauthenticated buffering has its own small budget. */
export async function readReceiptBody(req: IncomingMessage): Promise<Buffer> {
  const length = req.headers["content-length"];
  if (
    length !== undefined &&
    (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > LIMITS.receiptBytes)
  ) {
    throw new TransferError("invalid_receipt");
  }
  if (reads.active >= LIMITS.preAuthReads) {
    throw new TransferError("busy");
  }
  reads.active++;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readJsonBytes(req, LIMITS.receiptBytes),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new TransferError("interrupted"));
          req.destroy();
        }, LIMITS.receiptReadMs);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
    reads.active--;
  }
}
