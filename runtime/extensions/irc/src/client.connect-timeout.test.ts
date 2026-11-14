import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { connectIrcClient } from "./client.js";

/**
 * A connect that times out never hands its client back, so nothing else can
 * close its socket. Until 2026-10-18 the wait timed out and the socket stayed
 * open against the server.
 */
describe("connectIrcClient deadline", () => {
  let server: net.Server | undefined;

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  it("closes the socket when the server never welcomes the client in time", async () => {
    // Made before anything connects: the client's 50 ms deadline can pass before a loaded
    // runner has run the server's connection handler, and the test then waited on nothing.
    let resolveServerSideClosed: () => void = () => {};
    const serverSideClosed = new Promise<void>((resolve) => {
      resolveServerSideClosed = resolve;
    });
    server = net.createServer((socket) => {
      // Accept and say nothing: no 001 welcome ever arrives. Reading what the client
      // sends lets the stream see the client's end.
      socket.once("close", () => resolveServerSideClosed());
      socket.resume();
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;

    await expect(
      connectIrcClient({
        host: "127.0.0.1",
        port,
        tls: false,
        nick: "player-one",
        username: "player-one",
        realname: "Player One",
        connectTimeoutMs: 50,
      }),
    ).rejects.toMatchObject({ name: "TimeoutError", message: "IRC connect timed out after 50ms" });

    await expect(serverSideClosed).resolves.toBeUndefined();
  });
});
