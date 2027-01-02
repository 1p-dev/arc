import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  INITIALS_COLOR_PAIR_NAMES,
  formatInitialsAvatarValue,
  normalizeInitialsAvatarValue,
  normalizeInitialsHex,
  normalizeInitialsLetters,
  parseInitialsAvatarValue,
} from "../canon/initials-avatar.js";
import { projectAvatarHandlers } from "../gateway/server-methods/project-avatars.js";
import { projectsHandlers } from "../gateway/server-methods/projects.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { chatPictureFields } from "../sidebar/chat-picture-fields.js";
import { normalizeChatIconName } from "../sidebar/chat-picture.js";
import { configureProjectAvatarStorage } from "./avatars.js";
import {
  applyProjectGraph,
  createProject,
  exportProjectsBackupState,
  getProject,
  normalizeProjectAvatar,
  restoreProjectsBackupState,
  setSystemAgentIds,
  snapshotProjectGraph,
  updateProject,
} from "./store.js";
import type { ProjectAvatar } from "./types.js";

/**
 * Exact copy of today's reader of `initials`: drops any stored `avatar_value`
 * and answers `{ kind: "initials" }` without throwing.
 */
function legacyReadInitialsRow(row: { avatar_kind: string; avatar_value: string | null }): ProjectAvatar {
  if (row.avatar_kind === "default" || row.avatar_kind === "initials") {
    return { kind: row.avatar_kind };
  }
  throw new Error("unexpected_kind");
}

describe("initials-avatar form and checks", () => {
  it("lists the twelve named pairs with today's six unchanged and first", () => {
    expect(INITIALS_COLOR_PAIR_NAMES).toEqual([
      "indigo",
      "violet",
      "sky",
      "emerald",
      "amber",
      "rose",
      "blue",
      "teal",
      "lime",
      "orange",
      "fuchsia",
      "stone",
    ]);
  });

  it("accepts 1 or 2 letters or digits as a person counts them, and rejects signs or emoji", () => {
    expect(normalizeInitialsLetters("A")).toBe("A");
    expect(normalizeInitialsLetters(" AS ")).toBe("AS");
    expect(normalizeInitialsLetters("1p")).toBe("1p");
    expect(normalizeInitialsLetters("é")).toBe("é");
    expect(normalizeInitialsLetters("e\u0301")).toBe("é");
    expect(normalizeInitialsLetters("é2")).toBe("é2");
    expect(normalizeInitialsLetters("कि")).toBe("कि");
    expect(normalizeInitialsLetters("किकि")).toBe("किकि");

    for (const bad of ["", "   ", "ABC", "A!", "A B", "-", "🚀", "1\u20E3", "1️⃣", "A\uFE0F", null, 42]) {
      expect(normalizeInitialsLetters(bad), String(bad)).toBeNull();
    }
  });

  it("accepts only #rrggbb hexes and never free CSS", () => {
    expect(normalizeInitialsHex("#1E3A5F")).toBe("#1e3a5f");
    expect(normalizeInitialsHex(" #f0f9ff ")).toBe("#f0f9ff");
    for (const bad of ["#fff", "1e3a5f", "rgb(0,0,0)", "red", "url(javascript:alert(1))", "#12345g", ""]) {
      expect(normalizeInitialsHex(bad), bad).toBeNull();
    }
  });

  it("round-trips letters alone, pair alone, custom hexes alone, and combined", () => {
    const cases = [
      { text: "AS" },
      { color: { kind: "pair" as const, name: "emerald" as const } },
      { color: { kind: "custom" as const, bg: "#1e3a5f", fg: "#f0f9ff" } },
      { text: "é", color: { kind: "pair" as const, name: "stone" as const } },
      { text: "1p", color: { kind: "custom" as const, bg: "#1e3a5f", fg: "#f0f9ff" } },
    ];
    for (const choice of cases) {
      const encoded = formatInitialsAvatarValue(choice);
      expect(encoded).toBeTruthy();
      expect(parseInitialsAvatarValue(encoded)).toEqual(choice);
      expect(normalizeInitialsAvatarValue(encoded)).toBe(encoded);
    }
    expect(formatInitialsAvatarValue({})).toBeNull();
  });

  it("treats every malformed, unknown or CSS-injecting value as automatic (null), never throwing", () => {
    const badValues: unknown[] = [
      null,
      undefined,
      "",
      "not json",
      "{}",
      "[]",
      '{"text":""}',
      '{"text":"ABC"}',
      '{"text":"🚀"}',
      '{"color":"neon"}',
      '{"bg":"#1e3a5f"}',
      '{"fg":"#f0f9ff"}',
      '{"bg":"#fff","fg":"#000"}',
      '{"bg":"red","fg":"white"}',
      '{"bg":"url(x)","fg":"#ffffff"}',
      '{"color":"emerald","bg":"#1e3a5f","fg":"#f0f9ff"}',
      '{"text":"AS","extra":"x"}',
      `{"text":"AS","pad":"${"a".repeat(200)}"}`,
    ];
    for (const bad of badValues) {
      expect(parseInitialsAvatarValue(bad), String(bad)).toBeNull();
      expect(normalizeInitialsAvatarValue(bad), String(bad)).toBeNull();
    }
  });
});

describe("projects store, backup and chat boundary for initials values", () => {
  let directory = "";

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "project-initials-avatar-"));
    setOrchestrationDbPathForTests(join(directory, "data", "orchestration.db"));
    setPlayerOneDbPathForTests(join(directory, "1p.db"));
    setSystemAgentIds([]);
  });

  afterEach(() => {
    setSystemAgentIds([]);
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });

  it("stores, reads, resets, and stays readable by today's initials reader without error", () => {
    const value = formatInitialsAvatarValue({ text: "AS", color: { kind: "pair", name: "emerald" } })!;
    const project = createProject({ name: "Atlas Studio", avatar: { kind: "initials", value } });
    expect(project.avatar).toEqual({ kind: "initials", value });

    const row = getPlayerOneDb()
      .prepare("SELECT avatar_kind, avatar_value FROM projects WHERE id = ?")
      .get(project.id) as { avatar_kind: string; avatar_value: string | null };
    expect(row).toEqual({ avatar_kind: "initials", avatar_value: value });
    // Today's reader of `initials` takes a row with a value without an error.
    expect(legacyReadInitialsRow(row)).toEqual({ kind: "initials" });

    // Switching back to default or automatic initials clears avatar_value.
    const auto = updateProject(project.id, { avatar: { kind: "initials" } });
    expect(auto.avatar).toEqual({ kind: "initials" });
    const clearedRow = getPlayerOneDb()
      .prepare("SELECT avatar_kind, avatar_value FROM projects WHERE id = ?")
      .get(project.id) as { avatar_kind: string; avatar_value: string | null };
    expect(clearedRow).toEqual({ avatar_kind: "initials", avatar_value: null });
  });

  it("counts a bad stored row or bad backup initials value as automatic, never as an error", () => {
    const project = createProject({ name: "Bad Value Test" });
    getPlayerOneDb()
      .prepare("UPDATE projects SET avatar_kind = 'initials', avatar_value = ? WHERE id = ?")
      .run('{"bg":"expression(alert(1))","fg":"white"}', project.id);
    expect(getProject(project.id)?.avatar).toEqual({ kind: "initials" });
    expect(normalizeProjectAvatar({ kind: "initials", value: "garbage" })).toEqual({ kind: "initials" });

    // Backup round-trip keeps valid letters & colours and downgrades bad values to automatic.
    const customValue = formatInitialsAvatarValue({
      text: "é2",
      color: { kind: "custom", bg: "#1e3a5f", fg: "#f0f9ff" },
    })!;
    updateProject(project.id, { avatar: { kind: "initials", value: customValue } });
    const snapshot = exportProjectsBackupState();
    const backedUp = snapshot.projects.find((entry) => entry.id === project.id);
    expect(backedUp?.avatar).toEqual({ kind: "initials", value: customValue });

    restoreProjectsBackupState(snapshot);
    expect(getProject(project.id)?.avatar).toEqual({ kind: "initials", value: customValue });

    const corruptedSnapshot = {
      ...snapshot,
      projects: snapshot.projects.map((entry) =>
        entry.id === project.id
          ? { ...entry, avatar: { kind: "initials" as const, value: '{"color":"unknown"}' } }
          : entry,
      ),
    };
    restoreProjectsBackupState(corruptedSnapshot);
    expect(getProject(project.id)?.avatar).toEqual({ kind: "initials" });

    // Graph export/import preserves valid initials and downgrades invalid ones.
    updateProject(project.id, { avatar: { kind: "initials", value: customValue } });
    const graph = snapshotProjectGraph({ kind: "project", projectId: project.id });
    expect(graph.projects.find((entry) => entry.sourceId === project.id)?.avatar).toEqual({
      kind: "initials",
      value: customValue,
    });
    const importedId = "11111111-1111-4111-8111-111111111111";
    const badImportedId = "22222222-2222-4222-8222-222222222222";
    applyProjectGraph({
      projects: [
        {
          targetId: importedId,
          name: "Imported Good",
          description: null,
          avatar: { kind: "initials", value: customValue },
          create: true,
        },
        {
          targetId: badImportedId,
          name: "Imported Bad",
          description: null,
          avatar: { kind: "initials", value: "bad-css" },
          create: true,
        },
      ],
      memberships: [],
    });
    expect(getProject(importedId)?.avatar).toEqual({ kind: "initials", value: customValue });
    expect(getProject(badImportedId)?.avatar).toEqual({ kind: "initials" });
  });

  it("refuses a non-empty invalid initials value on project.avatar.set and project.update", async () => {
    configureProjectAvatarStorage(join(directory, "state"));
    const project = createProject({ name: "Strict Write" });

    expect(() => createProject({ name: "Bad Create", avatar: { kind: "initials", value: "garbage" } })).toThrow(
      "invalid_project_avatar_initials",
    );
    expect(() => updateProject(project.id, { avatar: { kind: "initials", value: '{"color":"neon"}' } })).toThrow(
      "invalid_project_avatar_initials",
    );

    let setReply: { ok: boolean; error?: { message: string } } | undefined;
    await projectAvatarHandlers["project.avatar.set"]?.({
      params: { projectId: project.id, avatar: { kind: "initials", value: "garbage" } },
      respond(ok: boolean, _payload?: unknown, error?: { message: string }) {
        setReply = { ok, error };
      },
    } as any);
    expect(setReply?.ok).toBe(false);
    expect(setReply?.error?.message).toBe("invalid_project_avatar_initials");

    let updateReply: { ok: boolean; error?: { message: string } } | undefined;
    await projectsHandlers["project.update"]?.({
      params: { projectId: project.id, avatar: { kind: "initials", value: '{"bg":"red","fg":"white"}' } },
      respond(ok: boolean, _payload?: unknown, error?: { message: string }) {
        updateReply = { ok, error };
      },
    } as any);
    expect(updateReply?.ok).toBe(false);
    expect(updateReply?.error?.message).toBe("invalid_project_avatar_initials");
    expect(getProject(project.id)?.avatar).toEqual({ kind: "default" });
  });

  it("keeps valid chat initials letters and colours, and falls back to automatic letters for a bad value", () => {
    const value = formatInitialsAvatarValue({ text: "AS", color: { kind: "pair", name: "emerald" } })!;
    expect(chatPictureFields({ avatarKind: "initials", avatarValue: value })).toEqual({
      avatarKind: "initials",
      avatarValue: value,
    });
    expect(chatPictureFields({ avatarKind: "initials", avatarValue: '{"color":"neon"}' })).toEqual({
      avatarKind: "initials",
      avatarValue: null,
    });
    expect(normalizeChatIconName("lucide:brain")).toBe("lucide:brain");
    expect(normalizeChatIconName(value)).toBeNull();
  });

  it("keeps letters and colours intact when updating only a project's name", () => {
    const pairValue = formatInitialsAvatarValue({ text: "AS", color: { kind: "pair", name: "emerald" } })!;
    const pairProject = createProject({ name: "Atlas Studio", avatar: { kind: "initials", value: pairValue } });
    const renamedPair = updateProject(pairProject.id, { name: "Atlas North" });
    expect(renamedPair.avatar).toEqual({ kind: "initials", value: pairValue });
    expect(getProject(pairProject.id)?.avatar).toEqual({ kind: "initials", value: pairValue });
    expect(
      getPlayerOneDb().prepare("SELECT avatar_kind, avatar_value FROM projects WHERE id = ?").get(pairProject.id),
    ).toEqual({ avatar_kind: "initials", avatar_value: pairValue });

    const customValue = formatInitialsAvatarValue({
      text: "1p",
      color: { kind: "custom", bg: "#1e3a5f", fg: "#f0f9ff" },
    })!;
    const customProject = createProject({ name: "Custom Studio", avatar: { kind: "initials", value: customValue } });
    const renamedCustom = updateProject(customProject.id, { name: "Custom North" });
    expect(renamedCustom.avatar).toEqual({ kind: "initials", value: customValue });
    expect(getProject(customProject.id)?.avatar).toEqual({ kind: "initials", value: customValue });
    expect(
      getPlayerOneDb().prepare("SELECT avatar_kind, avatar_value FROM projects WHERE id = ?").get(customProject.id),
    ).toEqual({ avatar_kind: "initials", avatar_value: customValue });
  });
});
