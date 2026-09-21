/**
 * What an offer CLAIMS about itself, read for a sentence and for nothing else.
 *
 * THE TWO NUMBERS ARE A PEER'S CLAIM, AND THIS IS THEIR ONE OWNER. An offer is
 * validated by the transfer component's `accept()` and by nobody else. A set
 * this instance TOOK is described from the component's own validated row, never
 * from here. The one thing that has only the claim to go on is an offer that
 * was REFUSED, which a chat is told once as a set that never began
 * (`instance-transfer-adapter.ts`): this reads the id and the two numbers for
 * that entry's `data` and its sentence, and decides nothing on them.
 *
 * A claim is WELL FORMED when the id has a set id's shape, the count is a whole
 * number from one to the most files a set may hold, and the size is a whole
 * number of bytes that many files could be. Anything else (a string, a
 * negative, `NaN`, `1e308`, a fraction) is NO claim at all: nothing is said
 * with a number that cannot be read, and such a refusal is a log line.
 *
 * NOTHING OF OURS IS WRITTEN INSIDE A PEER'S MESSAGE (operator, 2026-09-21).
 * That files are following is a typed entry beneath the message, in whatever
 * language the message is in, never a sentence added to somebody else's words.
 *
 * A leaf on purpose.
 */

/** The most files one set may hold (`instance-transfer/README.md`, "Limits"). A display bound here, never a rule. */
export const A2A_TRANSFER_CLAIM_MAX_FILES = 2_000;
/** The most bytes that many files could be, at the component's per-file ceiling. */
export const A2A_TRANSFER_CLAIM_MAX_BYTES = A2A_TRANSFER_CLAIM_MAX_FILES * 1_000_000_000;

export type A2aTransferOfferClaims = {
  setId: string;
  fileCount: number;
  totalBytes: number;
};

const SET_ID_SHAPE = /^[a-f0-9]{64}$/;

const wholeNumberWithin = (value: unknown, least: number, most: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= least && value <= most;

/** What an offer says about itself, or null unless ALL of it is well formed. */
export function a2aTransferOfferClaims(offer: unknown): A2aTransferOfferClaims | null {
  if (!offer || typeof offer !== "object" || Array.isArray(offer)) {
    return null;
  }
  const value = offer as Record<string, unknown>;
  return typeof value.setId === "string" &&
    SET_ID_SHAPE.test(value.setId) &&
    wholeNumberWithin(value.fileCount, 1, A2A_TRANSFER_CLAIM_MAX_FILES) &&
    wholeNumberWithin(value.totalBytes, 0, A2A_TRANSFER_CLAIM_MAX_BYTES)
    ? { setId: value.setId, fileCount: value.fileCount, totalBytes: value.totalBytes }
    : null;
}
