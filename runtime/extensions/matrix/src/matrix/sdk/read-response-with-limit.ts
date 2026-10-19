import { withTimeout } from "player-one/plugin-sdk/text-runtime";

/** One read within the idle deadline; a stalled stream is cancelled. */
async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  chunkTimeoutMs: number,
): Promise<Awaited<ReturnType<typeof reader.read>>> {
  let idle: AbortSignal | undefined;
  try {
    return await withTimeout(
      (signal) => {
        idle = signal;
        return reader.read();
      },
      { timeoutMs: chunkTimeoutMs, label: "matrix media chunk read" },
    );
  } catch (error) {
    // Only this read's own deadline is a stall; a stream errored by the request's
    // deadline keeps that error.
    if (idle?.aborted && error === idle.reason) {
      void reader.cancel().catch(() => undefined);
      throw new Error(`Matrix media download stalled: no data received for ${chunkTimeoutMs}ms`, { cause: error });
    }
    throw error;
  }
}

export async function readResponseWithLimit(
  res: Response,
  maxBytes: number,
  opts?: {
    onOverflow?: (params: { size: number; maxBytes: number; res: Response }) => Error;
    chunkTimeoutMs?: number;
  },
): Promise<Buffer> {
  const onOverflow =
    opts?.onOverflow ??
    ((params: { size: number; maxBytes: number }) =>
      new Error(`Content too large: ${params.size} bytes (limit: ${params.maxBytes} bytes)`));
  const chunkTimeoutMs = opts?.chunkTimeoutMs;

  const body = res.body;
  if (!body || typeof body.getReader !== "function") {
    const fallback = Buffer.from(await res.arrayBuffer());
    if (fallback.length > maxBytes) {
      throw onOverflow({ size: fallback.length, maxBytes, res });
    }
    return fallback;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = chunkTimeoutMs
        ? await readChunkWithIdleTimeout(reader, chunkTimeoutMs)
        : await reader.read();
      if (done) {
        break;
      }
      if (value?.length) {
        total += value.length;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {}
          throw onOverflow({ size: total, maxBytes, res });
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }

  return Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk)),
    total,
  );
}
