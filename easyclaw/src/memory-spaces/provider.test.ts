import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getPluginInstanceIdentity } from "../plugins/plugin-instance.js";
import {
  createPluginScopedMemorySpacesRuntime,
  getMemorySpaceProvider,
  hasMemorySpaceProvider,
  MemorySpaceProviderUnavailableError,
  type MemorySpaceProvider,
} from "./provider.js";
import {
  setTrustedMemorySpaceProviderPluginInstance,
  TRUSTED_MEMORY_SPACE_PROVIDER_PLUGIN_ID,
} from "./trusted-provider.js";

function provider(label: string): MemorySpaceProvider {
  return {
    listSpaces: () => [],
    getSnapshot: () => null,
    inspectPending: () => ({
      hasWork: false,
      inboxPath: "memory/inbox",
      inboxFiles: 0,
      inboxEntries: [],
      organizeOnce: [],
      pendingKeys: [],
    }),
    searchContext: () => ({ text: label, hits: [] }),
    files: {
      list: () => ({ path: ".", entries: [] }),
      search: ({ query }) => ({ path: ".", query, hits: [] }),
      read: () => ({
        path: "note.md",
        fileName: "note.md",
        mimeType: "text/markdown",
        size: 0,
        encoding: "utf-8",
        content: label,
      }),
      write: ({ path }) => ({ path }),
      edit: ({ path }) => ({ path, replacements: 1 }),
      move: ({ path, destinationPath }) => ({ from: path, path: destinationPath }),
      delete: ({ path }) => ({ path }),
      createDirectory: ({ path }) => ({ path }),
      deleteDirectory: ({ path }) => ({ path }),
    },
  };
}

const trustedRecord = {
  id: TRUSTED_MEMORY_SPACE_PROVIDER_PLUGIN_ID,
  source: "/plugins/team-orchestration/index.js",
};
const sameIdImpostorRecord = {
  id: TRUSTED_MEMORY_SPACE_PROVIDER_PLUGIN_ID,
  source: "/tmp/impostor/index.js",
};

describe("Memory Space provider registry", () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    setTrustedMemorySpaceProviderPluginInstance(getPluginInstanceIdentity(trustedRecord));
  });

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    setTrustedMemorySpaceProviderPluginInstance(undefined);
  });

  it("accepts only the exact loader-selected plugin instance", () => {
    const selected = provider("selected");
    const trusted = createPluginScopedMemorySpacesRuntime(getPluginInstanceIdentity(trustedRecord));
    const impostor = createPluginScopedMemorySpacesRuntime(
      getPluginInstanceIdentity(sameIdImpostorRecord),
    );

    expect(() => impostor.registerProvider(provider("impostor"))).toThrow(
      "memory_space_provider_plugin_not_authorized",
    );
    cleanups.push(trusted.registerProvider(selected));

    expect(hasMemorySpaceProvider()).toBe(true);
    expect(getMemorySpaceProvider()).toBe(selected);
  });

  it("makes a registration unavailable when the selected instance changes", () => {
    const firstIdentity = getPluginInstanceIdentity(trustedRecord);
    cleanups.push(
      createPluginScopedMemorySpacesRuntime(firstIdentity).registerProvider(provider("first")),
    );

    const replacementRecord = {
      id: TRUSTED_MEMORY_SPACE_PROVIDER_PLUGIN_ID,
      source: "/plugins/team-orchestration/reloaded.js",
    };
    const replacementIdentity = getPluginInstanceIdentity(replacementRecord);
    setTrustedMemorySpaceProviderPluginInstance(replacementIdentity);

    expect(hasMemorySpaceProvider()).toBe(false);
    expect(() => getMemorySpaceProvider()).toThrow(MemorySpaceProviderUnavailableError);

    const replacement = provider("replacement");
    cleanups.push(
      createPluginScopedMemorySpacesRuntime(replacementIdentity).registerProvider(replacement),
    );
    expect(getMemorySpaceProvider()).toBe(replacement);
  });

  it("unregisters only its own active registration", () => {
    const runtime = createPluginScopedMemorySpacesRuntime(getPluginInstanceIdentity(trustedRecord));
    const dispose = runtime.registerProvider(provider("active"));
    dispose();

    expect(hasMemorySpaceProvider()).toBe(false);
    expect(() => getMemorySpaceProvider()).toThrow(MemorySpaceProviderUnavailableError);
  });
});
