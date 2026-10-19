/**
 * Shared types for the provisioning modules.
 *
 * Their own module so `provision.ts`, `provision-tool-policy.ts` and
 * `agent-entry-canon.ts` can all reach them without importing each other in a
 * cycle.
 */
export type ProvisionLogger = { info: (msg: string) => void; warn: (msg: string) => void };

/**
 * What a caller may override. Nothing has to: the avatars are runtime assets
 * now (`runtime/assets/avatars/`, located by `canon/avatar-assets.ts`), so
 * provisioning resolves them itself and the parameter exists only so a test can
 * point at a fixture directory.
 */
export type ProvisionDeps = {
  avatarAssetsDir?: string;
  /**
   * The gateway's close (`gateway/boot-jobs.ts`), honoured between agents and
   * before the config write, never inside one.
   */
  signal?: AbortSignal;
};
