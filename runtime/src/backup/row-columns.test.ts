/**
 * An archived row is written only by the table's own columns, through the
 * appliers and on the real schema: a row with any other field is refused and
 * not written.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { workspaceApplier } from "./apply-entities.js";
import { contactListApplier } from "./apply-knowledge.js";
import type { ManifestEntity } from "./manifest.js";
import { flowArchiveSegment } from "./pack-flows.js";
import { quotedRowColumns, tableColumnNames } from "./row-columns.js";

const NOW = "2026-01-01T00:00:00.000Z";
const LIST = "list_guests";

/** None is a column of the table as its schema spells it. */
const NOT_COLUMNS = ["name /* label */", "NAME", '"name"', " name"];

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "row-columns-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  vi.stubEnv("PLAYER_ONE_HOME", join(directory, "home"));
  vi.stubEnv("WORKSPACE_BASE_PATH", join(directory, "workspaces"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function stage(path: string, value: unknown): void {
  const file = join(directory, "staging", path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

const context = () => ({
  stagingDir: join(directory, "staging"),
  resolution: "overwrite" as const,
  includeSecrets: true,
});

function entity(type: ManifestEntity["type"], id: string, path: string): ManifestEntity {
  return { type, id, name: id, path, sha256: "", bytes: 0, deps: [], partNumber: 1 };
}

function rowOf(table: string, id: string): Record<string, unknown> | undefined {
  return getOrchestrationDb().prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as
    | Record<string, unknown>
    | undefined;
}

describe("a workspace row", () => {
  const importWorkspace = async (first: Record<string, unknown>) => {
    const path = "workspaces/ws-1/metadata.json";
    stage(path, {
      ...first,
      id: "ws-1",
      slug: "reports",
      name: "Reports",
      kind: "workspace",
      createdAt: NOW,
      updatedAt: NOW,
    });
    await workspaceApplier.apply(entity("workspace", "ws-1", path), context());
  };

  it("is written when every field is a column", async () => {
    await importWorkspace({ description: "Monthly" });
    expect(rowOf("workspaces", "ws-1")).toMatchObject({ name: "Reports", description: "Monthly" });
  });

  it("is refused, with nothing written, when a field is not exactly a column", async () => {
    for (const field of NOT_COLUMNS) {
      await expect(importWorkspace({ [field]: "First" }), field).rejects.toThrow(/workspaces row has a field/);
      expect(rowOf("workspaces", "ws-1"), field).toBeUndefined();
    }
    expect(existsSync(join(directory, "workspaces"))).toBe(false);
  });
});

describe("a contact list's rows", () => {
  const contact = { id: "c-1", listId: LIST, displayName: "Ada", kind: "customer", createdAt: NOW, updatedAt: NOW };
  const channel = {
    id: "ch-1",
    contactId: "c-1",
    listId: LIST,
    channel: "email",
    address: "ada@example.com",
    urgencies: "[]",
    createdAt: NOW,
    updatedAt: NOW,
  };
  const importList = async (rows: { contact?: object; channel?: object }) => {
    const path = `contactLists/${flowArchiveSegment(LIST)}/bundle.json`;
    stage(path, {
      list: { id: LIST, name: "Guests", createdAt: NOW, updatedAt: NOW },
      contacts: [rows.contact ?? contact],
      channels: [rows.channel ?? channel],
    });
    await contactListApplier.apply(entity("contactList", LIST, path), context());
  };

  it("are written when every field is a column", async () => {
    await importList({});
    expect(rowOf("contacts", "c-1")).toMatchObject({ displayName: "Ada", listId: LIST });
    expect(rowOf("contact_channels", "ch-1")).toMatchObject({ address: "ada@example.com" });
  });

  it("are refused when a contact's or a channel's field is not exactly a column", async () => {
    await expect(importList({ contact: { DISPLAYNAME: "First", ...contact } })).rejects.toThrow(
      /contacts row has a field/,
    );
    expect(rowOf("contacts", "c-1")).toBeUndefined();
    await expect(importList({ channel: { ADDRESS: "first@example.com", ...channel } })).rejects.toThrow(
      /contact_channels row has a field/,
    );
    expect(rowOf("contact_channels", "ch-1")).toBeUndefined();
  });
});

describe("quotedRowColumns", () => {
  it("quotes every column, a keyword among them, in the row's order", () => {
    const columns = tableColumnNames(getOrchestrationDb(), "runs");
    expect(quotedRowColumns("runs", { order: 1, jobId: "job-1", id: "run-1" }, columns)).toEqual([
      '"order"',
      '"jobId"',
      '"id"',
    ]);
  });

  it("names the refused field, cut to a bounded length", () => {
    const field = "x".repeat(5_000);
    expect(() => quotedRowColumns("runs", { [field]: 1 }, new Set(["id"]))).toThrow(
      new Error(`the backup's runs row has a field that is not a column: "${"x".repeat(60)}"`),
    );
  });
});
