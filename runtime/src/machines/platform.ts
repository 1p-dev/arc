/**
 * A paired computer's platform as its Sidekick names it, in Arc's words. A naming fact with no imports, so the place
 * resolver (`acp/harness-client/place/place-for.ts`) and the harness permissions' computer check
 * (`agents/harness-permissions/computer.ts`) read it without pulling either one's graph into the other's (a static
 * path to the permissions index made start.ts's and scheduled.ts's lazy imports ineffective in the build, 27 Nov 2026).
 */

export type ComputerPlatform = "linux" | "macos" | "windows" | "unknown";

export function platformOf(value: string | undefined): ComputerPlatform {
  const text = (value ?? "").trim().toLowerCase();
  if (/^(win32|windows)/u.test(text)) {
    return "windows";
  }
  if (/^(darwin|mac)/u.test(text)) {
    return "macos";
  }
  return text.startsWith("linux") ? "linux" : "unknown";
}
