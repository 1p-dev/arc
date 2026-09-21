import { LIMITS } from "./contract.js";
import type { TransferOffer } from "./index.js";
/** Child process used by restart.test.ts; killed mid-transfer without graceful cleanup. */
import { testPeer, PURPOSE } from "./transfer.test-helpers.js";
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
