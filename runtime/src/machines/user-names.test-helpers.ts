/**
 * One table of ssh user names for both places that hold the rule: `readUser` in `validate.ts` (the boundary) and the
 * `machines` table's user CHECK (`player-one-db/machines-schema.ts`, the last line). Both tests read this list, so
 * the two rules cannot drift apart.
 *
 * No entry has surrounding white space: the boundary trims, the CHECK does not, and that difference is not the rule.
 */
export const USER_NAME_CASES: ReadonlyArray<{ user: string; ok: boolean }> = [
  { user: "deploy", ok: true },
  { user: "root", ok: true },
  { user: "_apt", ok: true },
  { user: "build.user", ok: true },
  { user: "ci-runner", ok: true },
  { user: "user_1", ok: true },
  { user: "A", ok: true },
  // A login may begin with a digit, as Linux allows.
  { user: "1p", ok: true },
  { user: "1user", ok: true },
  { user: "0a", ok: true },
  { user: "9-x", ok: true },
  { user: "1.2", ok: true },
  { user: "_1", ok: true },
  { user: "a".repeat(64), ok: true },
  { user: `${"1".repeat(63)}a`, ok: true },
  // All digits reads as a uid.
  { user: "0", ok: false },
  { user: "123", ok: false },
  { user: "1".repeat(64), ok: false },
  // Never an option dash or a leading dot.
  { user: "-x", ok: false },
  { user: "-", ok: false },
  { user: "-1", ok: false },
  { user: "-oProxyCommand=x", ok: false },
  { user: ".user", ok: false },
  { user: ".1", ok: false },
  // Length.
  { user: "", ok: false },
  { user: "u".repeat(65), ok: false },
  { user: `1${"a".repeat(64)}`, ok: false },
  // Nothing outside letters, digits, `_`, `.` and `-`.
  { user: "a@b", ok: false },
  { user: "1@b", ok: false },
  { user: "a b", ok: false },
  { user: "a\nb", ok: false },
  { user: "us;er", ok: false },
  { user: "x'y", ok: false },
  { user: "x$", ok: false },
  { user: "1$", ok: false },
  { user: "us/er", ok: false },
  { user: "usér", ok: false },
  { user: "1é", ok: false },
];
