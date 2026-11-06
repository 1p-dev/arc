import type { ByoApiTarget } from "../byo-oauth/types.js";
import type { ConnectionFormField, ConnectionManifest } from "../types.js";

/**
 * The manifest every bring-your-own-app cloud drive shares: an options step for
 * the app's public identifiers, then a credentials step whose secret field
 * captures the app's client secret straight into Vault.
 */
export function cloudDriveManifest(input: {
  id: string;
  label: string;
  description: string;
  optionsDescription: string;
  optionFields: ConnectionFormField[];
  secretLabel: string;
  secretDescription: string;
  /** The provider's API an agent can call through this connection. */
  api: readonly ByoApiTarget[];
}): ConnectionManifest {
  return {
    id: input.id,
    label: input.label,
    description: input.description,
    auth: { kind: "oauth2", bringYourOwnClient: true },
    setup: {
      steps: [
        {
          id: "options",
          stage: "options",
          form: {
            title: `Connect ${input.label}`,
            description: input.optionsDescription,
            fields: input.optionFields,
            skippable: false,
            submitLabel: "Continue",
          },
        },
        {
          id: "credentials",
          stage: "credentials",
          form: {
            title: `Add the ${input.secretLabel.toLowerCase()}`,
            description: `${input.secretDescription} It goes straight to this instance's encrypted Vault and is not shown to the agent.`,
            fields: [
              {
                type: "secret",
                id: "credentialRef",
                label: input.secretLabel,
                required: true,
                disablePasswordManager: true,
                persist: {
                  name: `${input.id}-app`,
                  label: "Save securely for this connection",
                  default: true,
                  title: `${input.label} app client secret`,
                  description: `The user's own ${input.label} app, used by Player One for folder sync.`,
                  kind: "credential-bundle",
                  tags: [input.id, "oauth-client", "cloud-drive"],
                  aliases: [`${input.label.toLowerCase()} app`, `${input.label.toLowerCase()} oauth client`],
                },
              },
            ],
            skippable: false,
            submitLabel: "Save and connect",
          },
        },
      ],
    },
    capabilities: [
      {
        id: "files",
        label: "Files",
        description: `Sync workspace folders with the connected ${input.label} account.`,
        access: ["readwrite"],
      },
      ...input.api.map((target) => ({
        id: target.capability,
        label: target.label,
        description: `Call the ${target.label} on ${target.host} through this connection.`,
        access: ["readwrite"],
      })),
    ],
    defaults: { access: "readwrite", maxConcurrentRequests: 1 },
  };
}

/** No provider options beyond the client ID. */
export function noClientOptions(): Record<string, string> {
  return {};
}
