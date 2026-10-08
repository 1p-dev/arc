/**
 * Every adapter's setup step is shown as a `form` card (`ui_show` with the
 * `form` template, the step's form as `data`), which is what the connections
 * tool tells the agent to do. Pinned: each step expands through the real
 * template and passes the canon's structural check, and each secret field
 * becomes a VaultField bound to `/__vault/<field id>`, so the answer carries
 * its native reference under that key.
 */

import { describe, expect, it } from "vitest";
import { LIMITS, validateCardStructure } from "../canon/a2ui-chat-catalogue.mjs";
import { expandTemplate } from "../ui-cards/templates/index.js";
import { EASY_TEST_SERVICE_CONNECTION_MANIFEST } from "./easy-test-service.js";
import { GOOGLE_WORKSPACE_CONNECTION_MANIFEST } from "./google-workspace.js";
import { MICROSOFT_365_CONNECTION_MANIFEST } from "./microsoft-365.js";
import type { ConnectionManifest } from "./types.js";

const MANIFESTS: ConnectionManifest[] = [
  GOOGLE_WORKSPACE_CONNECTION_MANIFEST,
  MICROSOFT_365_CONNECTION_MANIFEST,
  EASY_TEST_SERVICE_CONNECTION_MANIFEST,
];

const STEPS = MANIFESTS.flatMap((manifest) =>
  manifest.setup.steps.map((step) => ({ name: `${manifest.id} ${step.stage}`, step })),
);

describe("connection setup forms as cards", () => {
  it("has a step for every adapter, and a secret field somewhere, so the pins below are not vacuous", () => {
    expect(STEPS.length).toBeGreaterThanOrEqual(MANIFESTS.length);
    expect(STEPS.some(({ step }) => step.form.fields.some((field) => field.type === "secret"))).toBe(true);
  });

  it.each(STEPS)("$name expands through the form template and passes the canon", ({ step }) => {
    const expanded = expandTemplate("form", { ...step.form } as Record<string, unknown>, { limits: LIMITS });
    expect(expanded.ok ? [] : expanded.errors).toEqual([]);
    if (!expanded.ok) {
      return;
    }
    const checked = validateCardStructure(expanded.spec);
    expect(checked.ok ? [] : checked.errors).toEqual([]);

    const vaultPaths = expanded.spec.components
      .filter((component) => component.component === "VaultField")
      .map((component) => (component.value as { path?: string } | undefined)?.path);
    const secretIds = step.form.fields
      .filter((field) => field.type === "secret")
      .map((field) => `/__vault/${field.id}`);
    expect(vaultPaths).toEqual(secretIds);
  });
});
