import { generateSecureToken } from "easy/plugin-sdk/infra-runtime";

const SLACK_EXTERNAL_ARG_MENU_TOKEN_BYTES = 18;
const SLACK_EXTERNAL_ARG_MENU_TOKEN_LENGTH = Math.ceil(
  (SLACK_EXTERNAL_ARG_MENU_TOKEN_BYTES * 8) / 6,
);
const SLACK_EXTERNAL_ARG_MENU_TOKEN_PATTERN = new RegExp(
  `^[A-Za-z0-9_-]{${SLACK_EXTERNAL_ARG_MENU_TOKEN_LENGTH}}$`,
);
const SLACK_EXTERNAL_ARG_MENU_TTL_MS = 10 * 60 * 1000;

/**
 * Prefix of the `block_id` that carries an external-select menu's lookup token.
 * Slack posts it and sends it back on every keystroke in the menu, so the
 * reader takes either spelling and only the emitted one moves.
 */
export const SLACK_EXTERNAL_ARG_MENU_PREFIX = "easy_cmdarg_ext:";
export const LEGACY_SLACK_EXTERNAL_ARG_MENU_PREFIX = "openclaw_cmdarg_ext:";

const SLACK_EXTERNAL_ARG_MENU_PREFIXES = [
  SLACK_EXTERNAL_ARG_MENU_PREFIX,
  LEGACY_SLACK_EXTERNAL_ARG_MENU_PREFIX,
] as const;

export type SlackExternalArgMenuChoice = { label: string; value: string };
export type SlackExternalArgMenuEntry = {
  choices: SlackExternalArgMenuChoice[];
  userId: string;
  expiresAt: number;
};

function pruneSlackExternalArgMenuStore(
  store: Map<string, SlackExternalArgMenuEntry>,
  now: number,
): void {
  for (const [token, entry] of store.entries()) {
    if (entry.expiresAt <= now) {
      store.delete(token);
    }
  }
}

function createSlackExternalArgMenuToken(store: Map<string, SlackExternalArgMenuEntry>): string {
  let token = "";
  do {
    token = generateSecureToken(SLACK_EXTERNAL_ARG_MENU_TOKEN_BYTES);
  } while (store.has(token));
  return token;
}

export function createSlackExternalArgMenuStore() {
  const store = new Map<string, SlackExternalArgMenuEntry>();

  return {
    create(
      params: { choices: SlackExternalArgMenuChoice[]; userId: string },
      now = Date.now(),
    ): string {
      pruneSlackExternalArgMenuStore(store, now);
      const token = createSlackExternalArgMenuToken(store);
      store.set(token, {
        choices: params.choices,
        userId: params.userId,
        expiresAt: now + SLACK_EXTERNAL_ARG_MENU_TTL_MS,
      });
      return token;
    },
    readToken(raw: unknown): string | undefined {
      if (typeof raw !== "string") {
        return undefined;
      }
      const prefix = SLACK_EXTERNAL_ARG_MENU_PREFIXES.find((candidate) =>
        raw.startsWith(candidate),
      );
      if (!prefix) {
        return undefined;
      }
      const token = raw.slice(prefix.length).trim();
      return SLACK_EXTERNAL_ARG_MENU_TOKEN_PATTERN.test(token) ? token : undefined;
    },
    get(token: string, now = Date.now()): SlackExternalArgMenuEntry | undefined {
      pruneSlackExternalArgMenuStore(store, now);
      return store.get(token);
    },
  };
}
