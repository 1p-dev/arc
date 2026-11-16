/**
 * How a connected item's token reaches the Vault broker. Each adapter registers
 * its own projector here, the one instance that may refresh that provider's
 * tokens: Box's refresh tokens work once, so a second projector on the same item
 * would lose the connection. It registers its API targets with it, since those
 * are the only places the token may go.
 */
import type { ByoApiTarget } from "./types.js";

export type ByoBroker = (input: { itemId: string; material: Buffer }) => Promise<Buffer>;

export type ByoBrokerRegistration = {
  /** The provider's own API: the hosts and paths a use binding may send its token to. */
  apiTargets: readonly ByoApiTarget[];
  project: ByoBroker;
};

const brokers = new Map<string, ByoBrokerRegistration>();

export function registerByoBroker(consumer: string, registration: ByoBrokerRegistration): void {
  brokers.set(consumer, registration);
}

export function byoBroker(consumer: string): ByoBrokerRegistration | undefined {
  return brokers.get(consumer);
}

/** The environment name a proxied command reads the provider's token from. */
export function byoTokenEnvAlias(consumer: string): string {
  return `${consumer.replaceAll("-", "_").toUpperCase()}_ACCESS_TOKEN`;
}
