import type { ProviderUsageSnapshot, ProviderUsageWindow } from "@/gateway/providerUsage";

/**
 * An account held on a computer (plan A-1126-42): Google Antigravity's own
 * sign-in, kept by Google's app on one of the person's computers. Arc stores
 * which computer holds it and what the last read there said, and no secret.
 * The Accounts row (`onboard.status`'s `machineSignIn`), its usage and the
 * chats that set it up or sign it in again all read this module.
 *
 * The provider id and the statuses are runtime canon facts
 * (`runtime/src/canon/machine-sign-in.ts`); the UI cannot import the canon, so
 * it keeps copies, pinned by src/test/machine-sign-in-anchor.test.ts.
 */

/** The provider of Google Antigravity's own sign-in, held on a computer. */
export const GOOGLE_ANTIGRAVITY_PROVIDER = "google-antigravity";

/** What the last read on the computer said about its sign-in. */
export const MACHINE_SIGN_IN_STATUSES = ["signed-in", "needs-verifying", "expired"] as const;
export type MachineSignInStatus = (typeof MACHINE_SIGN_IN_STATUSES)[number];

/** What the Accounts row of a sign-in held on a computer shows (`onboard.status`). */
export interface MachineSignInRow {
  nodeId: string;
  computerName?: string;
  email?: string;
  /** The address is what the person told, which nothing checked. */
  emailUnchecked?: true;
  status: MachineSignInStatus;
  statusAt: number;
  plan?: string;
  /** The one harness that uses it (`antigravity`). */
  onlyHarness?: string;
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);

/** A well-formed `machineSignIn` from the wire, or nothing: a status this build cannot name is no row. */
export function parseMachineSignInRow(value: unknown): MachineSignInRow | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  const nodeId = text(row.nodeId);
  const status = row.status;
  if (!nodeId || !(MACHINE_SIGN_IN_STATUSES as readonly unknown[]).includes(status)) return undefined;
  const computerName = text(row.computerName);
  const email = text(row.email);
  const plan = text(row.plan);
  const onlyHarness = text(row.onlyHarness);
  return {
    nodeId,
    status: status as MachineSignInStatus,
    statusAt: typeof row.statusAt === "number" && Number.isFinite(row.statusAt) ? row.statusAt : 0,
    ...(computerName ? { computerName } : {}),
    ...(email ? { email } : {}),
    ...(email && row.emailUnchecked === true ? { emailUnchecked: true as const } : {}),
    ...(plan ? { plan } : {}),
    ...(onlyHarness ? { onlyHarness } : {}),
  };
}

/** What the page calls the one harness an account serves ("Antigravity"); an unknown one by its id. */
const HARNESS_WORDS: Readonly<Record<string, string>> = { antigravity: "Antigravity" };

export function onlyHarnessLabel(harness: string): string {
  return HARNESS_WORDS[harness] ?? harness;
}

/**
 * What the account's usage says in place of bars: Google shares no quota left with apps like Arc, so there is never a
 * reading to draw (the lead, 27 Nov 2026). Arc shows each turn's usage and rests the account at Google's limit.
 */
export const MACHINE_SIGN_IN_NO_QUOTA_LINE =
  "Google doesn't share how much is left with apps like Arc. Arc shows what each turn used, and pauses this sign-in when Google says the limit is reached.";

/** The skill the setup and sign-in chats start with. */
export const ANTIGRAVITY_SETUP_SKILL = "antigravity-setup";

/** The first message of the chat that sets Google Antigravity up (the card's "Set up with my assistant"). */
export const ANTIGRAVITY_SETUP_PROMPT =
  "Set up Google Antigravity for me using the antigravity-setup skill. Ask me which of my computers to use.";

/** The first message of the chat that signs a computer's Google Antigravity in again (the row's "Sign in again"). */
export function antigravitySignInAgainPrompt(computer: string): string {
  return `My Google Antigravity sign-in on ${computer} needs signing in again. Use the antigravity-setup skill.`;
}

/** The computer as the row names it: its name at the last read, the usage entry's, else its node id. */
export function computerOf(row: MachineSignInRow, usage?: ProviderUsageSnapshot): string {
  return row.computerName ?? usage?.signIn?.computerName ?? row.nodeId;
}

/**
 * The usage entry of the account: the one its profile id names, else the one read on its computer (the usage entries
 * of the sign-ins carry no profile id until the account does).
 */
export function machineSignInUsage(
  snapshots: readonly ProviderUsageSnapshot[] | undefined,
  account: { profileId: string; nodeId: string },
): ProviderUsageSnapshot | undefined {
  const list = snapshots ?? [];
  return (
    list.find((snap) => snap.profileId === account.profileId) ??
    list.find((snap) => !snap.profileId && snap.signIn?.nodeId === account.nodeId)
  );
}

/** One group of the account's windows ("Gemini Models"), each window by its span ("Week", "5 hours"). */
export interface MachineUsageGroup {
  title: string;
  windows: Array<ProviderUsageWindow & { span: string }>;
}

function spanWords(span: string): string {
  return /^5\s*h$/iu.test(span) ? "5 hours" : span;
}

/** The windows by group, as the usage entry names them ("Gemini Models · Week"), in its order. */
export function machineUsageGroups(windows: readonly ProviderUsageWindow[]): MachineUsageGroup[] {
  const groups: MachineUsageGroup[] = [];
  for (const window of windows) {
    const cut = window.label.lastIndexOf(" · ");
    const title = cut >= 0 ? window.label.slice(0, cut) : "";
    const span = spanWords(cut >= 0 ? window.label.slice(cut + 3) : window.label);
    const group = groups.find((entry) => entry.title === title) ?? groups[groups.push({ title, windows: [] }) - 1];
    group.windows.push({ ...window, span });
  }
  return groups;
}

/** The row's short bar: the first weekly window, as the other accounts show their week. */
export function machineWeekWindow(windows: readonly ProviderUsageWindow[]): ProviderUsageWindow | undefined {
  return windows.find((window) => /(^|· )Week$/u.test(window.label));
}
