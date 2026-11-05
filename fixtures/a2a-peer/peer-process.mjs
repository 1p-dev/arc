#!/usr/bin/env node
/**
 * Run the deterministic peer as its own process, so a caller that cannot
 * resolve `@a2a-js/sdk` can still have one. Node resolves the SDK from this
 * directory's `node_modules`, which is what keeps the pin out of
 * `runtime/package.json`.
 *
 * Usage: node peer-process.mjs --script '<json>' [--port 0] [--name "peer"]
 *
 * It prints one line of JSON on stdout -- `{"url":"http://127.0.0.1:<port>"}` --
 * as soon as it is listening, because the port is ephemeral and the caller has
 * no other way to learn it. SIGTERM closes the server and exits 0.
 */

import process from "node:process";
import { replyFromScript, startDeterministicPeer } from "./peer.mjs";

function readArg(flag, fallback) {
  const index = process.argv.indexOf(flag);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}

const script = JSON.parse(readArg("--script", "[]"));
const port = Number.parseInt(readArg("--port", "0"), 10);
const name = readArg("--name", "A2A harness peer");

const peer = await startDeterministicPeer({
  reply: replyFromScript(script),
  name,
  port: Number.isFinite(port) ? port : 0,
  control: true,
});

process.stdout.write(`${JSON.stringify({ url: peer.url })}\n`);

let closing = false;
const shutdown = async () => {
  if (closing) {
    return;
  }
  closing = true;
  await peer.close().catch(() => {});
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
