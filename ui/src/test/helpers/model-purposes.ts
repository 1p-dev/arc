// The admin model pages' `models.purposes` fixture: the RPC's own answer on the
// fixture catalogue (fake providers and models only), written by
// runtime/src/gateway/server-methods/model-purposes.ui-fixture.test.ts, which
// fails when the runtime's answer drifts from it. A UI test takes a fresh copy
// and changes only what its case needs.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelPurposes } from "@/gateway/modelPurposesApi";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "model-purposes.json");

/** A fresh copy of the fixture answer. */
export function fixtureModelPurposes(): ModelPurposes {
  return JSON.parse(readFileSync(FIXTURE, "utf8")) as ModelPurposes;
}
