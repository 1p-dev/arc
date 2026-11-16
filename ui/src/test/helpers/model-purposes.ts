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

import type { PurposeListRow, PurposeLists } from "@/gateway/modelPurposesApi";

/** One row of a kind's list, usable and unplaced unless the case says otherwise. */
export function listRow(over: Partial<PurposeListRow> & Pick<PurposeListRow, "key" | "provider" | "name">): PurposeListRow {
  return { usable: true, placed: false, ...over };
}

/** A kind's two lists, in the answer's own shape, with the rows turned off for the kind when a test gives some. */
export function kindLists(
  routable: PurposeListRow[],
  notRoutable: PurposeListRow[] = [],
  customised = false,
  off: PurposeListRow[] = [],
): PurposeLists {
  return { routable, notRoutable, off, customised };
}
