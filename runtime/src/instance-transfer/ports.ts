import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { TransferEvent, TransferPurpose, TransferRefusal } from "./contract.js";
import type { TransferSource } from "./source.js";

export type TransferFetchInit = {
  method: "GET" | "HEAD" | "POST";
  headers?: Record<string, string>;
  body?: Buffer;
  signal: AbortSignal;
  redirect: "error";
};
/** Byte counts are the additional partial bytes and publication bytes still needed. */
export type TransferReservation = {
  release(): void;
  revalidate(p: { partialBytes: number; publishBytes: number }): Promise<{ ok: true } | TransferRefusal>;
};
export type InstanceTransferPorts = {
  localPeerId(): string;
  verifyRequest(req: IncomingMessage, body: Buffer | null): Promise<{ ok: true; peerId: string } | { ok: false }>;
  /** Throw TransferFetchRefusal for a terminal local policy refusal; other throws remain retryable. */
  signedFetch(peerId: string, url: string, init: TransferFetchInit): Promise<Response>;
  publicBaseUrl(): string | null;
  mayServe(q: { peerId: string; setId: string; purpose: TransferPurpose }): Promise<boolean>;
  openSource(sourceRef: string): Promise<TransferSource | TransferRefusal>;
  admitStorage(bytes: number, destination: string): Promise<TransferReservation | TransferRefusal>;
  publish(p: {
    tempPath: string;
    relativePath: string;
    destination: string;
  }): Promise<{ publishedRef: string } | TransferRefusal>;
  findExisting?(p: {
    destination: string;
    relativePath: string;
    sha256: string;
    length: number;
  }): Promise<{ publishedRef: string } | null>;
  /** Where a set received into `destination` keeps its partial files, when not the component's temp root: a private directory the consumer owns. */
  tempRootFor?(destination: string): string | undefined;
  onEvent(e: TransferEvent): void | Promise<void>;
  now?: () => number;
};
export type InstanceTransferOptions = {
  db?: DatabaseSync;
  tempRoot?: string;
  allowLoopbackHttp?: boolean;
  /** Override the per-peer concurrent serve cap (default `LIMITS.peerConcurrency`). */
  peerConcurrency?: number;
  /** Override the global concurrent serve cap (default `LIMITS.globalConcurrency`). */
  globalConcurrency?: number;
};
