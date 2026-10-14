import { replaceCliName, replaceCliNamePrefix, resolveCliName, startsWithCliName } from "./cli-name.js";
import { normalizeProfileName } from "./profile-utils.js";

const PROFILE_FLAG_RE = /(?:^|\s)--profile(?:\s|=|$)/;
const DEV_FLAG_RE = /(?:^|\s)--dev(?:\s|$)/;

export function formatCliCommand(
  command: string,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): string {
  const cliName = resolveCliName();
  const normalizedCommand = replaceCliName(command, cliName);
  const profile = normalizeProfileName(env.PLAYER_ONE_PROFILE);
  if (!profile) {
    return normalizedCommand;
  }
  if (!startsWithCliName(normalizedCommand)) {
    return normalizedCommand;
  }
  if (PROFILE_FLAG_RE.test(normalizedCommand) || DEV_FLAG_RE.test(normalizedCommand)) {
    return normalizedCommand;
  }
  return replaceCliNamePrefix(normalizedCommand, (match) => `${match} --profile ${profile}`);
}
