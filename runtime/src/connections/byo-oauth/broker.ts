/**
 * How a connected item's token reaches the Vault broker. Each adapter registers
 * its own projector here, the one instance that may refresh that provider's
 * tokens: Box's refresh tokens work once, so a second projector on the same item
 * would lose the connection.
 */
export type ByoBroker = (input: { itemId: string; material: Buffer }) => Promise<Buffer>;

const brokers = new Map<string, ByoBroker>();

export function registerByoBroker(consumer: string, broker: ByoBroker): void {
  brokers.set(consumer, broker);
}

export function byoBroker(consumer: string): ByoBroker | undefined {
  return brokers.get(consumer);
}
