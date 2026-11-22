/**
 * How big a picture is kept: the one owner of the sizes (and of the number
 * that says which size a stored picture was made at).
 *
 * A LEAF ON PURPOSE. It imports nothing, so the picture encoder, the avatar
 * upload, the HTTP image loader, the card's reader and the migration can all
 * take the numbers without taking each other's graphs.
 *
 * WHY THERE ARE TWO SIZES. An agent's picture of this installation is drawn on
 * the Agents page at up to about 344 CSS pixels wide, so on a 2x screen a
 * portrait needs about 1,000 pixels on its long edge to be sharp. It was kept
 * at 250 (as a 256-color PNG, which also bands a face), and every card on the
 * page was soft (Frank, 21 Nov 2026: "agent images always seem lo-res in the
 * agents main page"). What goes to a peer is a different matter: a share card
 * and an agent's picture on the paired wire are small, bounded by the peer's
 * own cap on what it fetches (`a2a/outbound-fetch.ts`, 512 KB), and a picture
 * we fetch from a peer stays the size a peer sends.
 */

/** The longer side of a picture of one of this installation's agents, as it is kept. */
export const AGENT_PICTURE_MAX_EDGE = 1024;

/**
 * The longer side of a picture that goes to a peer, or that a peer sent us:
 * a share card's picture, the agent route's answer to another service, and the
 * copy kept of an imported agent's.
 */
export const PEER_PICTURE_MAX_EDGE = 250;

/**
 * The longer side of a project's picture as it is kept. Project pictures are
 * served at `/__avatars__/projects/`, which answers without sign-in, and they
 * are drawn small, so they stay at the size that may leave the installation
 * (see `PEER_PICTURE_MAX_EDGE`), whatever size the crop produced.
 */
export const PROJECT_PICTURE_MAX_EDGE = 250;

/**
 * How a kept picture was made, recorded on its agent's card beside the digest
 * of what it was made from (`flowdown/runtime/agent-card-names.ts`).
 *
 * 1 (never written; a card with no number is this) is the 250 px palette PNG;
 * 2 is the full-size WebP at `AGENT_PICTURE_MAX_EDGE`. A built-in picture whose
 * source is unchanged is made again when its card says an older number than
 * this one, which is how a core agent sharpens on its next boot without its
 * asset changing. Raise it when the encoding changes again.
 */
export const AGENT_PICTURE_ENCODING = 2;
