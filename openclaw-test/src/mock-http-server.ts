/**
 * Mock HTTP server for poller trigger tests.
 *
 * Starts on an ephemeral port, serves a programmable response body.
 * Tests use `setResponse()` to change what the server returns between
 * poller ticks, exercising the state-hash delta detection path.
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { AddressInfo } from "node:net";

export interface MockResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: string | object;
}

export class MockHttpServer {
  private server: Server | null = null;
  private current: MockResponse = { status: 200, body: {} };
  private requests: { method: string; url: string; headers: Record<string, string>; body: string }[] = [];

  async start(): Promise<{ url: string; port: number }> {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const addr = this.server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${addr.port}`, port: addr.port };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) =>
      this.server!.close((err) => (err ? reject(err) : resolve())),
    );
    this.server = null;
  }

  setResponse(response: MockResponse): void {
    this.current = response;
  }

  /** Capture of every request the server has received. Cleared by `reset()`. */
  getRequests(): ReadonlyArray<{ method: string; url: string; headers: Record<string, string>; body: string }> {
    return this.requests;
  }

  reset(): void {
    this.requests = [];
    this.current = { status: 200, body: {} };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    this.requests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers as Record<string, string>,
      body,
    });

    const { status = 200, headers = {}, body: respBody = {} } = this.current;
    const payload = typeof respBody === "string" ? respBody : JSON.stringify(respBody);
    const finalHeaders = {
      "content-type": typeof respBody === "string" ? "text/plain" : "application/json",
      ...headers,
    };
    res.writeHead(status, finalHeaders);
    res.end(payload);
  }
}
