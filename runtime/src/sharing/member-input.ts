/**
 * The mark on everything a member of a share sends into a chat: its words, a share notice and a file note. They are
 * another installation's (`remote`), and they join a turn that is already running, with that turn's tools; they never
 * start one. The steer gate reads `shareMember` (`agents/pi-embedded-runner/runs.ts`), and this is the one place that
 * sets it (`member-input.guard.test.ts` lists who may use it). Pass it only for input the member route has proved
 * against the share's roster, or for a notice this installation wrote about a share.
 */
export const SHARE_MEMBER_INPUT = { messageOrigin: "remote", shareMember: true } as const;
