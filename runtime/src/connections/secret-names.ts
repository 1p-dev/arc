import type { ConnectionAccount, ConnectionManifest } from "./types.js";

/**
 * The manifests with a name of its own for each client secret a further account would save. Signing
 * in turns the first secret's item into the connection, under the same name and another kind, so a
 * second secret under that name is refused. A provider with no connection keeps the plain name, so a
 * retry replaces its own secret and leaves nothing behind.
 */
export function withFreeSecretNames(
  manifests: readonly ConnectionManifest[],
  accounts: readonly Pick<ConnectionAccount, "adapter">[],
  now: number = Date.now(),
): ConnectionManifest[] {
  const connected = new Set(accounts.map((account) => account.adapter));
  return manifests.map((manifest) =>
    connected.has(manifest.id)
      ? {
          ...manifest,
          setup: {
            ...manifest.setup,
            steps: manifest.setup.steps.map((step) => ({
              ...step,
              form: {
                ...step.form,
                fields: step.form.fields.map((field) =>
                  field.persist
                    ? { ...field, persist: { ...field.persist, name: `${field.persist.name}-${now.toString(36)}` } }
                    : field,
                ),
              },
            })),
          },
        }
      : { ...manifest },
  );
}
