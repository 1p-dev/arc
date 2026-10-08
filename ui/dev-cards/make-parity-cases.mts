/**
 * The parity cases: every `<template>.demo.json` fixture (and `stats.inbox`,
 * `hotels.strip`, `items.deck-demo`) under runtime/src/ui-cards/templates/fixtures,
 * as the retired templates expanded them (each fixture's `expected`; the
 * expanders went with DECISIONS 60, the fixtures stay for the UI's tests), into
 * card records that
 * `gallery-lists.html` draws between two lines of a mock reply. The fixtures
 * hold the v3 demo's own data (planning/ui-cards/demo/easy-cards-v2.html),
 * so each card can be set beside its demo section again
 * (planning/ui-cards/lanes/parity.md). Nothing here ships.
 *
 *   cd runtime && node --import tsx ../ui/dev-cards/make-parity-cases.mts
 *   cd ui && VITE_NO_HTTPS=1 npx vite --port 3291 --strictPort --host 127.0.0.1
 *   open http://127.0.0.1:3291/dev-cards/gallery-lists.html?cases=/dev-cards/parity-cases.json
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dir = path.join(root, "runtime/src/ui-cards/templates/fixtures");
const extra = new Set(["stats.inbox.json", "hotels.strip.json", "items.deck-demo.json"]);
const files = fs
  .readdirSync(dir)
  .filter((file) => file.endsWith(".demo.json") || extra.has(file))
  .sort();
const records = files.map((file) => {
  const { input, expected: result } = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as {
    input: { name: string; data: Record<string, unknown> };
    expected: { ok: boolean; errors?: unknown[]; title?: string; spec: unknown; data: unknown; finalActions: string[]; wait: boolean };
  };
  const id = file.replace(/\.json$/, "");
  if (!result.ok) return { id, template: input.name, errors: result.errors };
  return {
    id,
    template: input.name,
    record: {
      version: "0.9.1",
      catalogue: "easy-chat",
      uiId: `ui_${id.replace(/[^a-z0-9]/g, "")}`,
      sessionKey: "gallery",
      projectId: null,
      title: result.title ?? id,
      spec: result.spec,
      data: result.data,
      template: { name: input.name, version: 1, args: input.data },
      finalActions: result.finalActions,
      wait: result.wait,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-08T00:00:00Z",
      updatedAt: "2026-10-08T00:00:00Z",
      answeredEntryId: null,
    },
  };
});
const out = path.join(root, "ui/dev-cards/parity-cases.json");
fs.writeFileSync(out, `${JSON.stringify(records, null, 1)}\n`);
console.log(`wrote ${records.length} cases to ${out}`);
