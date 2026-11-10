/**
 * The channels cards are projected to: a card shown in a turn from one of
 * them is sent there as text with buttons (`channels.ts`). Telegram first
 * (DECISIONS 40); WhatsApp and email get nothing yet. Its own module so the
 * prompt build can ask whether a turn can show a card without loading the
 * channel delivery code.
 */
export const CARD_PROJECTION_CHANNELS: ReadonlySet<string> = new Set(["telegram"]);
