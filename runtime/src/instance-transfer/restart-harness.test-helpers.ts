import { LIMITS } from "./contract.js";
import type { TransferOffer } from "./index.js";
/** Child process used by restart.test.ts; killed mid-transfer without graceful cleanup. */
import { testPeer, PURPOSE } from "./transfer.test-helpers.js";

/** The same response, whose body stops after `limit` bytes and never ends. */
function stallAfter(response: Response, limit: number): Response {
  const reader = response.body!.getReader();
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent >= limit) {
        // The rest never arrives: the process is killed while it waits.
        await new Promise<never>(() => {});
      }
      const piece = await reader.read();
      if (piece.done) {
        controller.close();
        return;
      }
      const take = piece.value.subarray(0, limit - sent);
      sent += take.byteLength;
      controller.enqueue(take);
    },
  });
  return new Response(body, { status: response.status, headers: response.headers });
}
process.once(
  "message",
  (input: { secret: string; origin: string; root: string; offer: TransferOffer; pause: boolean }) => {
    void (async () => {
      const peer = await testPeer(
        "beta",
        Buffer.from(input.secret, "base64"),
        new Map([["alpha", input.origin]]),
        input.root,
      );
      if (input.pause) {
        const now = peer.ports.now!;
        peer.ports.now = () => {
          peer.advance(LIMITS.checkpointMs);
          return now();
        };
        // THIS PROCESS NEVER FINISHES THE LARGE FILE. The checkpoint message is
        // sent and SIGSTOP follows in its send callback, while the download
        // keeps going; over loopback it once finished the whole file first, so
        // the resumed process had nothing left to ask for (one request, not
        // two). The large file's bytes now stop, for good, past two checkpoint
        // strides and short of its length, whatever the timing.
        peer.intercept = async (response, url) =>
          url.endsWith("/f/1") ? stallAfter(response, LIMITS.checkpointBytes * 2 + 1024 * 1024) : response;
      }
      let paused = false;
      const observe = (event: Parameters<typeof peer.ports.onEvent>[0]) => peer.events.push(event);
      peer.ports.onEvent = (event) => {
        observe(event);
        if (input.pause && !paused && event.type === "fetching" && event.filesDone >= 1 && event.bytesDone > 65_536) {
          paused = true;
          process.send?.({ type: "checkpoint", status: peer.component.status(input.offer.setId) }, () =>
            process.kill(process.pid, "SIGSTOP"),
          );
        }
      };
      const accepted = await peer.component.accept({
        fromPeerId: "alpha",
        offer: input.offer,
        purpose: PURPOSE,
        destination: peer.destination,
      });
      if (!accepted.ok) {
        throw new Error(accepted.reason);
      }
      await peer.component.touch();
      process.send?.({ type: "done", status: peer.component.status(input.offer.setId) });
      process.once("message", () => {
        void peer.close().then(() => process.exit(0));
      });
    })().catch(() => {
      process.send?.({ type: "failed" });
      process.exitCode = 1;
    });
  },
);
