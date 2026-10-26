/**
 * The installed `share-files` consumer, for the flows that offer, accept and
 * revoke. A leaf, so the send, fetch and arrival modules reach the consumer
 * without importing the installer that wires them as its event handlers.
 */

import type { ShareFilesConsumer } from "./transfer-consumer.js";

let instance: ShareFilesConsumer | null = null;

export function setShareFilesConsumer(consumer: ShareFilesConsumer | null): void {
  instance = consumer;
}

/** The consumer, or null before `installShareFiles()` ran. */
export function shareFilesConsumer(): ShareFilesConsumer | null {
  return instance;
}
