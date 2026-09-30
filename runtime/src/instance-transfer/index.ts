/** The sole consumer boundary. No A2A, agent, chat or workspace implementation imports. */
export { createInstanceTransfer } from "./component.js";
export { registerInstanceTransferHandler, dispatchInstanceTransfer } from "./registration.js";
export { LIMITS, TransferFetchRefusal } from "./contract.js";
/** The component's own offer check, for a consumer that carries offers in a message of its own. */
export { parseOffer } from "./validation.js";
export type {
  TransferOffer,
  TransferPurpose,
  TransferRefusal,
  TransferRefusalToken,
  TransferEvent,
  TransferStatus,
  TransferSummary,
  TransferListQuery,
} from "./contract.js";
export type {
  InstanceTransferPorts,
  InstanceTransferOptions,
  TransferFetchInit,
  TransferReservation,
} from "./ports.js";
export type { TransferSource } from "./source.js";
