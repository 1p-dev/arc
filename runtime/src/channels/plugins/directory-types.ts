import type { PlayerOneConfig } from "../../config/types.js";

export type DirectoryConfigParams = {
  cfg: PlayerOneConfig;
  accountId?: string | null;
  query?: string | null;
  limit?: number | null;
};
