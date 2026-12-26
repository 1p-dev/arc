/**
 * What a chat on its own account pool gets for pictures and PDFs: an inbound picture is described on an account only
 * that pool holds, and a tool the pool keeps from working is still offered, so its call says why and how to fix it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoutingKind } from "../../canon/routing-kinds.js";
import { buildProviderRegistry, runCapability } from "../../media-understanding/runner.js";
import { withMediaFixture } from "../../media-understanding/runner.test-utils.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../auth-profiles/store.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../providers/store.js";
import { resetRoutingDbDegradedWarnForTests } from "../routing/pool-fence-seen.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import { runForSandboxedReader, runInTurnUseScope } from "../turn-use-scope.js";
import { createImageTool } from "./image-tool.js";
import { createPdfTool } from "./pdf-tool.js";

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/woAAn8B9FD5fHAAAAAASUVORK5CYII=";

const inPool = <T>(poolId: string, fn: () => T): T =>
  runInTurnUseScope({ unattended: false, outside: false, poolId }, fn);

function writePool(id: string, name: string, accountOrder: string[], off: RoutingKind[] = []) {
  writeAccountPool({
    id,
    name,
    isDefault: id === "default",
    accountOrder,
    strategy: { kind: "inherit" },
    ...(off.length > 0 ? { disabledKinds: Object.fromEntries(off.map((kind) => [kind, true as const])) } : {}),
  });
}

/** One OpenAI key, in whichever pools the case puts it. */
async function onInstall(fn: (agentDir: string) => Promise<void>) {
  await withStateDirEnv("kind-pool-tools-", async ({ tempRoot }) => {
    setRoutingDbPathForTests(`${tempRoot}/routing.db`);
    setProvidersDbPathForTests(`${tempRoot}/providers.db`);
    clearRuntimeAuthProfileStoreSnapshots();
    try {
      saveAuthProfileStore({
        version: 1,
        profiles: { "openai:key": { type: "api_key", provider: "openai", key: "sk-openai-fixture" } }, // secret-scan-ok
      });
      clearRuntimeAuthProfileStoreSnapshots();
      await fn(resolvePlayerOneCodingAgentDir());
    } finally {
      clearRuntimeAuthProfileStoreSnapshots();
      closeRoutingStore();
      setRoutingDbPathForTests(null);
      closeProvidersStore();
      setProvidersDbPathForTests(null);
      closePlayerOneDb();
    }
  });
}

describe("pictures and PDFs in a chat on its own account pool", () => {
  beforeEach(() => resetRoutingDbDegradedWarnForTests());
  afterEach(() => resetRoutingDbDegradedWarnForTests());

  it("describes an inbound picture on an account only the chat's pool holds", async () => {
    await onInstall(async (agentDir) => {
      writePool("default", "Default Pool", []);
      writePool("g1", "G1", ["openai:key"]);
      const describeImage = vi.fn(async () => ({ text: "a red square", model: "any" }));
      const describeIn = async (poolId: string) => {
        let texts: string[] = [];
        await withMediaFixture(
          { filePrefix: "kind-pool-picture", extension: "png", mediaType: "image/png", fileContents: Buffer.from("x") },
          async ({ ctx, media, cache }) => {
            const result = await inPool(poolId, () =>
              runCapability({
                capability: "image",
                cfg: {},
                ctx,
                attachments: cache,
                media,
                agentDir,
                providerRegistry: buildProviderRegistry({
                  openai: { id: "openai", capabilities: ["image"], describeImage },
                }),
              }),
            );
            texts = result.outputs.map((output) => output.text);
          },
        );
        return texts;
      };
      expect(await describeIn("g1")).toEqual(["a red square"]);
      expect(await describeIn("default")).toEqual([]);
      expect(describeImage).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ["the use is switched off in the pool", ["openai:key"], ["image-description", "pdf-reading"], "switched off"],
    ["the pool holds no account for it", [], [], "has no account for describing images"],
  ] as const)("still offers both tools when %s, and a call names the pool", async (_case, accounts, off, words) => {
    await onInstall(async (agentDir) => {
      writePool("default", "Default Pool", ["openai:key"]);
      writePool("g1", "G1", [...accounts], [...off]);
      await inPool("g1", async () => {
        expect(createPdfTool({ config: {}, agentDir })).not.toBeNull();
        const image = createImageTool({ config: {}, agentDir });
        expect(image).not.toBeNull();
        const refusalOfCall = async () =>
          await image?.execute("call", { prompt: "what is it", image: PIXEL }).then(
            () => "",
            (error: unknown) => String(error),
          );
        const refusal = await refusalOfCall();
        expect(refusal).toContain("G1");
        expect(refusal).toContain(words);
        // A sandboxed session is told the reason, never the pool's name.
        const sandboxed = await runForSandboxedReader(refusalOfCall);
        expect(sandboxed).toContain("This isn't used in this chat's account pool.");
        expect(sandboxed).not.toContain("G1");
      });
    });
  });

  it("leaves both tools out when no account of the installation serves them", async () => {
    await onInstall(async (agentDir) => {
      saveAuthProfileStore({ version: 1, profiles: {} });
      clearRuntimeAuthProfileStoreSnapshots();
      writePool("g1", "G1", []);
      inPool("g1", () => {
        expect(createImageTool({ config: {}, agentDir })).toBeNull();
        expect(createPdfTool({ config: {}, agentDir })).toBeNull();
      });
    });
  });
});
