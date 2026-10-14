import { listManualFoldSources } from "../context-sources/store.js";
import { getAllFlowTriggerSubscriptions } from "../flowdown/list.js";
import { listVoiceCredentialVaultBindings, type VoiceCredentialVaultBinding } from "../voice/credentials.js";
import {
  findNativePlayerOneVaultReferencePaths,
  registerVaultItemReferenceSource,
  type VaultItemReference,
  type VaultItemReferenceSource,
} from "./references.js";
import type { VaultStoredItem } from "./types.js";

const DYNAMIC_TOOL_SLOT_ALIAS_PREFIX = "player-one:dynamic-tool-secret:";

type FoldSourceReferenceRecord = {
  id: string;
  name: string;
  config: Record<string, unknown>;
};

type FlowTriggerReferenceRecord = {
  id: string;
  flowName: string;
  workspaceId: string;
  declaration: Record<string, unknown>;
};

export type VaultReferenceSourceDependencies = {
  listVoiceBindings: () => readonly VoiceCredentialVaultBinding[];
  listFoldSources: () => readonly FoldSourceReferenceRecord[];
  listFlowTriggers: () => Promise<readonly FlowTriggerReferenceRecord[]>;
};

function nativeReference(
  referenceId: string,
  source: string,
  location: string,
  consumer: string,
  purpose: string,
  kind: VaultItemReference["kind"] = "native-ref",
): VaultItemReference {
  return {
    referenceId,
    kind,
    source,
    location,
    consumer,
    purpose,
  };
}

export function createPlayerOneVaultReferenceSource(
  dependencies: VaultReferenceSourceDependencies,
): VaultItemReferenceSource {
  return {
    id: "player-one-plugin-integrations",
    async listReferences(item: VaultStoredItem): Promise<VaultItemReference[]> {
      const references: VaultItemReference[] = [];

      for (const binding of dependencies.listVoiceBindings()) {
        if (binding.ref.id !== item.id) {
          continue;
        }
        references.push(
          nativeReference(
            `voice:${binding.credentialId}`,
            "voice-credentials",
            `Voice credential ${binding.credentialId}`,
            `voice:${binding.provider}`,
            `Use for ${binding.kind ?? "shared"} voice requests`,
          ),
        );
      }

      for (const source of dependencies.listFoldSources()) {
        for (const path of findNativePlayerOneVaultReferencePaths(source.config, item.id)) {
          references.push(
            nativeReference(
              `fold:${source.id}:${path}`,
              "fold-sources",
              `Fold source ${source.name} (${source.id}) · config.${path}`,
              `fold:${source.id}`,
              "Authenticate a Fold context source",
            ),
          );
        }
      }

      for (const trigger of await dependencies.listFlowTriggers()) {
        for (const path of findNativePlayerOneVaultReferencePaths(trigger.declaration, item.id)) {
          references.push(
            nativeReference(
              `flow:${trigger.id}:${path}`,
              "flow-triggers",
              `Flow ${trigger.flowName} (${trigger.workspaceId}) · trigger ${trigger.id} · declaration.${path}`,
              `flow:${trigger.id}`,
              "Run a compiled flow trigger",
            ),
          );
        }
      }

      for (const alias of item.metadata.aliases) {
        if (!alias.startsWith(DYNAMIC_TOOL_SLOT_ALIAS_PREFIX)) {
          continue;
        }
        const slot = alias.slice(DYNAMIC_TOOL_SLOT_ALIAS_PREFIX.length);
        if (!slot) {
          continue;
        }
        references.push(
          nativeReference(
            `dynamic-tool:${slot}`,
            "dynamic-tools",
            `Dynamic tool secret slot ${slot}`,
            "dynamic-tools",
            "Inject into a configured dynamic tool",
            "integration-link",
          ),
        );
      }

      return references;
    },
  };
}

export function registerPlayerOneVaultReferenceSources(stateDir?: string): void {
  registerVaultItemReferenceSource(
    createPlayerOneVaultReferenceSource({
      listVoiceBindings: () => listVoiceCredentialVaultBindings(stateDir),
      listFoldSources: () => listManualFoldSources(),
      listFlowTriggers: () => getAllFlowTriggerSubscriptions(),
    }),
  );
}
