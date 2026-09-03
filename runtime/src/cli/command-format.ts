import {
  replaceCliName,
  replaceCliNamePrefix,
  resolveCliName,
  startsWithCliName,
} from "./cli-name.js";
import { normalizeProfileName } from "./profile-utils.js";

const PROFILE_FLAG_RE = /(?:^|\s)--profile(?:\s|=|$)/;
const DEV_FLAG_RE = /(?:^|\s)--dev(?:\s|$)/;

export function formatCliCommand(
  command: string,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): string {
  const cliName = resolveCliName();
  const normalizedCommand = replaceCliName(command, cliName);
  const profile = normalizeProfileName(env.EASY_PROFILE);
  if (!profile) {
    return normalizedCommand;
  }
  // The command has already been rewritten into the invoked name, so the test
  // below has to accept BOTH spellings. A copy of the prefix pattern that knew
  // only the stored one stopped matching the moment the default became `easy`,
  // and every profile user was handed a command for the wrong profile.
  if (!startsWithCliName(normalizedCommand)) {
    return normalizedCommand;
  }
  if (PROFILE_FLAG_RE.test(normalizedCommand) || DEV_FLAG_RE.test(normalizedCommand)) {
    return normalizedCommand;
  }
  return replaceCliNamePrefix(normalizedCommand, (match) => `${match} --profile ${profile}`);
}
