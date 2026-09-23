/**
 * The anonymous person: the face a person is drawn with when nobody has a
 * picture of them. A head and shoulders in a neutral slate, so it reads as
 * "a person" on both themes and never as somebody in particular.
 *
 * THE one copy of this artwork, shared by every surface that draws a person
 * from outside (a contact on People & agents, a remote speaker in a chat, the
 * recipient of a send to the other side). `lib/agentAvatar.ts` exports it as
 * the fallback for a person; nothing should import this file directly.
 *
 * A data URI for the reasons `easy-mark.ts` gives: it needs no request, so it
 * cannot fail, and it feeds the same `<img>` fallback chain as a URL. The
 * square fills the round avatar container, which clips it to a circle.
 */
const PERSON_AVATAR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" fill="#94a3b8"/>
  <circle cx="32" cy="25" r="11" fill="#f1f5f9"/>
  <path fill="#f1f5f9" d="M10 64v-4c0-11.6 9.8-19 22-19s22 7.4 22 19v4z"/>
</svg>`;

export const PERSON_AVATAR_DATA_URI = `data:image/svg+xml,${encodeURIComponent(PERSON_AVATAR_SVG)}`;
