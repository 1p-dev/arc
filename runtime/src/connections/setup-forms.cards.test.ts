/**
 * Every adapter's setup step reaches the agent with its form as a ready card
 * (`ui-cards/form-card.ts`), which the connections tool tells the agent to
 * show with ui_show as it is. Pinned: each step's card builds through
 * ui_show's own build (the canon's validator and data model rules) and waits
 * for its submit; each secret field becomes a VaultField bound to
 * `/__vault/<field id>`, so the answer carries its native reference under
 * that key; and the catalogue action hands the card out beside the step.
 */

import { describe, expect, it } from "vitest";
import { createConnectionsTool } from "../agents/tools/connections-tool.js";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  LIMITS,
  validateCardStructure,
  validateDataModel,
  vaultFieldTakesLongText,
} from "../canon/a2ui-chat-catalogue.mjs";
import { createCardBuilder } from "../ui-cards/build.js";
import { formCard } from "../ui-cards/form-card.js";
import { CHANNEL_CONNECT_PACKS } from "./channel-packs.js";
import { CLOUD_DRIVE_DESCRIPTORS } from "./cloud-drive/adapter.js";
import { connectCard, GOOGLE_SETUP_OFFER_NOTE, googleSetupOfferCard } from "./connect-card.js";
import { CUSTOM_OAUTH_CONNECTION_MANIFEST } from "./custom-oauth/manifest.js";
import { GOOGLE_WORKSPACE_CONNECTION_MANIFEST } from "./google-workspace.js";
import { MICROSOFT_365_CONNECTION_MANIFEST } from "./microsoft-365.js";
import { PLAYER_ONE_TEST_SERVICE_CONNECTION_MANIFEST } from "./player-one-test-service.js";
import type { ConnectionManifest } from "./types.js";

const MANIFESTS: ConnectionManifest[] = [
  GOOGLE_WORKSPACE_CONNECTION_MANIFEST,
  MICROSOFT_365_CONNECTION_MANIFEST,
  CUSTOM_OAUTH_CONNECTION_MANIFEST,
  PLAYER_ONE_TEST_SERVICE_CONNECTION_MANIFEST,
  ...CLOUD_DRIVE_DESCRIPTORS.map((descriptor) => descriptor.manifest),
];

const STEPS = MANIFESTS.flatMap((manifest) =>
  manifest.setup.steps.map((step) => ({ name: `${manifest.id} ${step.stage}`, step })),
);

const builder = createCardBuilder({
  validate: validateCardStructure,
  validateDataModel,
  limits: LIMITS,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
});

describe("the card an agent offers when something is not connected", () => {
  it.each(MANIFESTS)("$id is a card ui_show shows as it is, with a link to its steps on the page", (manifest) => {
    const card = connectCard(manifest);
    const built = builder.build(
      card as never,
      { sessionKey: "agent:main:main" },
      { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", at: "2026-10-09T00:00:00.000Z" },
    );
    expect(built).toMatchObject({ ok: true });
    expect(card.components.find((component) => component.component === "Link")).toMatchObject({
      href: `/admin/connections?connect=${manifest.id}`,
    });
  });

  it("builds the Google setup offer card through ui_show's validator with the skill's exact labels and events", () => {
    const card = googleSetupOfferCard();
    const built = builder.build(
      card as never,
      { sessionKey: "agent:main:main" },
      { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", at: "2026-10-09T00:00:00.000Z" },
    );
    expect(built.ok ? [] : built.errors).toEqual([]);
    expect(built).toMatchObject({
      ok: true,
      record: {
        wait: true,
        title: "Connect your Gmail",
        finalActions: ["set_up_together", "set_up_myself"],
      },
    });
    expect(card.components).toContainEqual(
      expect.objectContaining({
        component: "Button",
        label: "Do it with me (recommended)",
        action: { event: { name: "set_up_together" } },
      }),
    );
    expect(card.components).toContainEqual(
      expect.objectContaining({
        component: "Button",
        label: "I'll do it myself",
        action: { event: { name: "set_up_myself" } },
      }),
    );
    expect(GOOGLE_WORKSPACE_CONNECTION_MANIFEST.setup.steps.map((step) => step.stage)).toEqual([
      "options",
      "credentials",
    ]);
  });
});

describe("connection setup forms as cards", () => {
  it("has a step for every adapter, and a secret field somewhere, so the pins below are not vacuous", () => {
    expect(STEPS.length).toBeGreaterThanOrEqual(MANIFESTS.length);
    expect(STEPS.some(({ step }) => step.form.fields.some((field) => field.type === "secret"))).toBe(true);
  });

  it.each(STEPS)(
    "$name is a card ui_show shows as it is, waiting for its submit, each secret bound to the vault",
    ({ step }) => {
      const card = formCard(step.form);
      const built = builder.build(
        card,
        { sessionKey: "agent:main:main" },
        { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", at: "2026-10-09T00:00:00.000Z" },
      );
      expect(built.ok ? [] : built.errors).toEqual([]);
      if (!built.ok) {
        return;
      }
      expect(built.record).toMatchObject({ wait: true, finalActions: ["submit"], title: step.form.title });
      const vaultPaths = card.components
        .filter((component) => component.component === "VaultField")
        .map((component) => (component.value as { path?: string } | undefined)?.path);
      const secretIds = step.form.fields
        .filter((field) => field.type === "secret" && !field.showWhen)
        .map((field) => `/__vault/${field.id}`);
      expect(vaultPaths).toEqual(secretIds);
      expect(Object.keys(card.data.answers)).not.toContain("__vault");
      for (const field of step.form.fields) {
        if (field.showWhen) {
          expect(card.data.answers).not.toHaveProperty(field.id);
          expect(
            card.components.some(
              (component) => (component.value as { path?: string } | undefined)?.path === `/answers/${field.id}`,
            ),
          ).toBe(false);
        }
      }
    },
  );

  // A downloaded credential file goes in the long vault field, which takes it by Choose file or paste with every line
  // kept; a one-line secret stays in the masked input (operator, 2026-10-20).
  it("asks for Google's downloaded OAuth client JSON in the long vault field, and keeps one-line secrets one line", () => {
    const vaultFields = (manifest: ConnectionManifest) =>
      manifest.setup.steps.flatMap((step) =>
        formCard(step.form).components.filter((component) => component.component === "VaultField"),
      );
    const [google] = vaultFields(GOOGLE_WORKSPACE_CONNECTION_MANIFEST);
    expect(google).toMatchObject({ variant: "longText", value: { path: "/__vault/credentialRef" } });
    expect(vaultFieldTakesLongText(google)).toBe(true);
    for (const field of vaultFields(MICROSOFT_365_CONNECTION_MANIFEST)) {
      expect(field.variant).toBeUndefined();
      expect(vaultFieldTakesLongText(field)).toBe(false);
    }
    // The form card writes the variant only when the field names one.
    const asked = formCard({
      title: "Key",
      fields: [{ type: "secret", id: "key", label: "Key", variant: "longText" }],
    });
    const plain = formCard({ title: "Key", fields: [{ type: "secret", id: "key", label: "Key" }] });
    expect(asked.components.find((component) => component.component === "VaultField")?.variant).toBe("longText");
    expect(plain.components.find((component) => component.component === "VaultField")).not.toHaveProperty("variant");
  });

  it("is handed out by the catalogue beside each step, so the agent never rebuilds a form", async () => {
    const tool = createConnectionsTool(
      { agentId: "main", sessionKey: "agent:main:chat-1", senderIsOwner: true },
      { getRuntime: () => ({ catalogue: async () => MANIFESTS }) as never, getProjectId: () => "project-1" },
    );
    const result = (await tool.execute("call", { action: "catalogue" } as never, {} as never)) as {
      details?: { adapters?: ConnectionManifest[] };
    };
    const adapters = result.details?.adapters ?? [];
    expect(adapters.map((adapter) => adapter.id)).toEqual(MANIFESTS.map((manifest) => manifest.id));
    for (const adapter of adapters) {
      const steps = adapter.setup.steps as Array<
        ConnectionManifest["setup"]["steps"][number] & { card?: unknown; when?: string }
      >;
      const formSteps =
        adapter.id === "google-workspace"
          ? (() => {
              expect(steps[0]).toEqual({
                id: "offer",
                stage: "offer",
                when: GOOGLE_SETUP_OFFER_NOTE,
                card: googleSetupOfferCard(),
              });
              return steps.slice(1);
            })()
          : steps;
      for (const step of formSteps) {
        expect(step.card, `${adapter.id} ${step.stage}`).toEqual(formCard(step.form));
      }
    }
  });
});

describe("the token apps the Connections page connects itself", () => {
  it.each(CHANNEL_CONNECT_PACKS)("$channel saves every field to Vault, each under a config key", (pack) => {
    expect(pack.step.form.fields.length).toBeGreaterThan(0);
    for (const field of pack.step.form.fields) {
      expect(field.type).toBe("secret");
      expect(field.persist?.name).toMatch(new RegExp(`^player-one-${pack.channel}-`));
      expect(pack.secretKeys[field.id]).toBeTruthy();
    }
    expect(pack.consoleUrl).toMatch(/^https:/);
  });
});
