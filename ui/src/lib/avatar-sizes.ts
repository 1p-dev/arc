/**
 * How big an avatar is saved by the crop dialog (`components/AvatarCropDialog.tsx`): the longer side, in pixels,
 * for every avatar the dialog makes (an agent's, a project's, a contact's, branding's).
 *
 * The runtime keeps an agent's picture at its full size, `AGENT_PICTURE_MAX_EDGE` in
 * `runtime/src/agents/avatar-sizes.ts`, and the Agents page draws one at up to about 344 CSS px wide, so a crop of
 * 512 px was the limit of how sharp an upload could be (Frank, 21 Nov 2026: "agent images always seem lo-res").
 * The UI cannot import that file, so this is its copy, and `test/avatar-sizes.parity.test.ts` fails when the two
 * drift.
 */
export const AVATAR_CROP_EDGE = 1024;
