/** `ui_preferences` key holding per-instance sidebar starter chat state. */
export const STARTER_CHATS_PREFS_KEY = "sidebar.starterChats";

export type StarterChatsPref = {
  v: 1;
  enabled: boolean;
  used: string[];
  dismissed: boolean;
};

/** Initial state written when first-run setup finishes on a fresh install. */
export const INITIAL_STARTER_CHATS_PREF: StarterChatsPref = {
  v: 1,
  enabled: true,
  used: [],
  dismissed: false,
};
