import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { clearConfigCache, writeConfigFile } from "../../../src/config/config.js";
import { clearConfigSnapshotCache, readConfigFileSnapshotForWrite } from "../../../src/config/io.js";
import { withEnvAsync } from "../../../src/test-utils/env.js";
import { feishuPlugin } from "./channel.js";

/**
 * Feishu is the only channel that overrides `config.setAccountEnabled` instead
 * of taking the shared factory in `plugin-sdk/channel-config-helpers.ts`. That
 * puts it outside the core tripwire in `config/write-provenance-preserved.test.ts`,
 * which keys on the shared helpers.
 *
 * It matters because `channels remove --account` and `onboard-channels` write
 * the adapter's result with no explicit baseline, relying on provenance riding
 * through. The override is a root spread today, so it does; if it ever becomes
 * a clone, both callers start failing closed with nothing naming the cause.
 *
 * This asserts the outcome rather than the shape: apply the override to a
 * config read for write, persist WITHOUT threading the baseline, and require
 * the change to land. The config here deliberately has no `meta.lastTouchedAt`,
 * because the revision bridge would otherwise resolve the write regardless and
 * the test would pass against a broken override (#439).
 */
describe("feishu setAccountEnabled override preserves write provenance", () => {
  it("an unthreaded write of its result still lands", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-provenance-"));
    const configPath = path.join(home, "openclaw.json");
    await fs.writeFile(
      configPath,
      `${JSON.stringify(
        { channels: { feishu: { enabled: true, appId: "cli_probe" } } },
        null,
        2,
      )}\n`,
      "utf8",
    );

    await withEnvAsync({ OPENCLAW_CONFIG_PATH: configPath }, async () => {
      clearConfigCache();
      clearConfigSnapshotCache();

      const { snapshot } = await readConfigFileSnapshotForWrite();
      // Optional on the adapter type. If feishu ever drops the override and
      // takes the shared factory, this test's premise is gone and the core
      // tripwire covers it instead -- so say that rather than assert non-null.
      const setAccountEnabled = feishuPlugin.config.setAccountEnabled;
      if (!setAccountEnabled) {
        throw new Error(
          "feishu no longer overrides setAccountEnabled; delete this test, the core tripwire covers the shared factory",
        );
      }
      const next = setAccountEnabled({
        cfg: snapshot.config,
        accountId: "default",
        enabled: false,
      });

      // No writeOptions on purpose: that is exactly how `channels/remove.ts`
      // and `onboard-channels.ts` persist this adapter's result.
      await writeConfigFile(next);

      const persisted = JSON.parse(await fs.readFile(configPath, "utf-8")) as {
        channels?: { feishu?: { enabled?: boolean } };
      };
      expect(persisted.channels?.feishu?.enabled).toBe(false);
    });

    await fs.rm(home, { recursive: true, force: true });
  });
});
