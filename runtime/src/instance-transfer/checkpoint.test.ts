import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { LIMITS } from "./contract.js";
import { downloadFile } from "./download.js";
import { Partials } from "./partials.js";
import { initialRow, TransferStore } from "./store.js";
import { offer, pair, PURPOSE } from "./transfer.test-helpers.js";

it.each([0, 100])(
  "bounds checkpoints by bytes AND elapsed time over real sockets, elapsed per write=%s",
  async (advance) => {
    const p = await pair();
    try {
      const clock = p.b.ports.now!;
      const now = () => {
        p.b.advance(advance ? LIMITS.checkpointMs : 0);
        return clock();
      };
      p.b.ports.now = now;
      let revalidations = 0;
      const bytes = randomBytes(LIMITS.checkpointBytes * 3 + 123);
      const value = await offer(p.a, p.b, { large: bytes });
      const row = initialRow({
        offer: value,
        peerId: p.a.id,
        purpose: PURPOSE,
        direction: "inbound",
        now: now(),
      });
      row.destination = p.b.destination;
      const file = new TransferStore(p.a.db).files(value.setId)[0];
      const checkpoints: Array<{ bytes: number; at: number }> = [];
      const started = now();
      await downloadFile({
        ports: p.b.ports,
        row,
        file,
        partials: new Partials(p.b.id, p.b.tempRoot),
        signal: AbortSignal.timeout(30_000),
        revalidate: async () => {
          revalidations++;
        },
        checkpoint: async (count) => {
          checkpoints.push({ bytes: count, at: now() });
        },
      });
      expect((await fsp.readFile(path.join(p.b.destination, "large"))).equals(bytes)).toBe(true);
      expect(revalidations).toBeLessThanOrEqual(checkpoints.length + 2);
      if (advance === 0) {
        expect(checkpoints).toEqual([]);
      } else {
        expect(checkpoints.length).toBeGreaterThanOrEqual(2);
        expect(checkpoints.length).toBeLessThanOrEqual(3);
        let previous = { bytes: 0, at: started };
        for (const checkpoint of checkpoints) {
          expect(checkpoint.bytes - previous.bytes).toBeGreaterThanOrEqual(LIMITS.checkpointBytes);
          expect(checkpoint.at - previous.at).toBeGreaterThanOrEqual(LIMITS.checkpointMs);
          previous = checkpoint;
        }
      }
    } finally {
      await p.close();
    }
  },
);
