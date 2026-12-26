/**
 * The keys in `routing_settings` that hold what a harness's setting was before it was replaced whole
 * (`decideHarnessPoolValue`): `<prefix><harness>:<when, in ms>`. Nothing reads one back, and it stays on this
 * installation: a backup leaves it out (`backup/instance-databases.ts`).
 */
export const REPLACED_HARNESS_SETTINGS_PREFIX = "harnessPoolReplaced:";
