export type MemoryCitationsMode = "auto" | "on" | "off";

/**
 * The memory plugin's settings. Only the citations mode is left: the per-agent
 * memory index and its QMD backend (`backend`, `qmd`) were removed on
 * 2026-11-15, and a stored config that still holds them loads and loses them
 * at the boot (retired-memory-search-keys.ts).
 */
export type MemoryConfig = {
  citations?: MemoryCitationsMode;
};
