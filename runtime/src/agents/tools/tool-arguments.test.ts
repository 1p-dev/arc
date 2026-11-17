import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { FlowdownCredentialIdentitySchema } from "../../flowdown/credential-identity.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import { VAULT_REF_SCHEMA } from "./oc-vault-tool.params.js";
import {
  assertToolArguments,
  canonicaliseParameterSpellings,
  declaredParameterNames,
  findUnknownParameters,
  nearestParameterName,
  prepareCheckedToolArguments,
  readLegacyRefsInToolArguments,
  TOOL_ARGUMENT_REFUSAL_CODE,
} from "./tool-arguments.js";
import { readPlatformRefusalCodeFromText } from "./tool-refusal.js";

/** The shape of `workspace_write_file`'s parameters that matter here. */
const WRITE_FILE = {
  name: "workspace_write_file",
  parameters: {
    type: "object",
    required: ["path", "content"],
    properties: {
      workspaceId: { type: "string" },
      path: { type: "string" },
      content: { type: "string" },
    },
  },
};

/** `memory_system_settings_set`'s parameters, as the tool declares them. */
const SETTINGS_SET = {
  name: "memory_system_settings_set",
  parameters: {
    type: "object",
    required: ["slug"],
    properties: {
      slug: { type: "string" },
      threshold_files: { type: "integer" },
      threshold_minutes: { type: "integer" },
      enabled: { type: "boolean" },
    },
  },
};

function refusalOf(run: () => unknown): { code?: string; message: string } {
  try {
    run();
  } catch (error) {
    const text = (error as Error).message;
    const parsed = JSON.parse(text) as { message: string };
    return { code: readPlatformRefusalCodeFromText(text), message: parsed.message };
  }
  throw new Error("expected a refusal");
}

describe("the schema check", () => {
  it("answers a schema failure with the coded refusal the nudge reads", () => {
    const refusal = refusalOf(() =>
      assertToolArguments(WRITE_FILE, { path: "notes.md", content: { text: "hi" }, workspaceId: "ws-1" }),
    );
    expect(refusal.code).toBe(TOOL_ARGUMENT_REFUSAL_CODE);
    expect(refusal.message).toContain("content");
    expect(refusal.message).toContain("did not run");
    // The echoed call is dropped from the sentence.
    expect(refusal.message).not.toContain("Received arguments");
  });

  it("passes arguments the schema accepts, coercion included", () => {
    expect(() => assertToolArguments(SETTINGS_SET, { slug: "team", threshold_files: "4" })).not.toThrow();
  });

  it("leaves a tool with no schema alone", () => {
    expect(() => assertToolArguments({ name: "free" }, { anything: true })).not.toThrow();
  });
});

// Skills run B on mai (2026-11-17): a manager called timer with action "add"
// and was told only "action: must be equal to one of the allowed values".
describe("a value outside its field's list", () => {
  const TIMER_LIKE = {
    name: "timer",
    parameters: Type.Object(
      {
        action: optionalStringEnum(["set", "cancel", "list"] as const),
        delay_seconds: Type.Optional(Type.Number()),
        among: Type.Optional(Type.Union([Type.Literal("team"), Type.Literal("my_teams"), Type.Literal("any")])),
        steps: Type.Optional(Type.Array(Type.Object({ kind: stringEnum(["read", "write"] as const) }))),
      },
      { additionalProperties: false },
    ),
  };

  it("names the values the field takes, beside the runner's own line", () => {
    const refusal = refusalOf(() => assertToolArguments(TIMER_LIKE, { action: "add" }));
    expect(refusal.code).toBe(TOOL_ARGUMENT_REFUSAL_CODE);
    expect(refusal.message).toContain("must be equal to one of the allowed values");
    expect(refusal.message).toContain('action takes "set", "cancel" or "list", not "add".');
    expect(refusal.message).toContain("did not run");
  });

  it("reads a union of literals and a field inside an array, by its path", () => {
    const refusal = refusalOf(() =>
      assertToolArguments(TIMER_LIKE, { among: "all", steps: [{ kind: "read" }, { kind: "delete" }] }),
    );
    expect(refusal.message).toContain('among takes "team", "my_teams" or "any", not "all".');
    expect(refusal.message).toContain('steps.1.kind takes "read" or "write", not "delete".');
    expect(refusal.message).not.toContain("steps.0");
  });

  it("names at most eight such values in one refusal, and counts the rest", () => {
    const steps = Array.from({ length: 11 }, () => ({ kind: "delete" }));
    const refusal = refusalOf(() => assertToolArguments(TIMER_LIKE, { steps }));
    expect(refusal.message).toContain('steps.7.kind takes "read" or "write", not "delete".');
    expect(refusal.message).not.toContain("steps.8.kind takes");
    expect(refusal.message).toContain("And 3 more values outside their fields' lists.");
  });

  it("adds nothing for a value the field takes when another field fails", () => {
    const refusal = refusalOf(() => assertToolArguments(TIMER_LIKE, { action: "set", delay_seconds: { soon: true } }));
    expect(refusal.message).toContain("delay_seconds");
    expect(refusal.message).not.toContain(" takes ");
  });
});

describe("unknown parameters", () => {
  it("refuses a nested object the tool does not take, and lists what it does take", () => {
    const args = { slug: "team-notes", settings: { sleep: { enabled: true } } };
    const refusal = refusalOf(() => prepareCheckedToolArguments(SETTINGS_SET, args));

    expect(refusal.code).toBe(TOOL_ARGUMENT_REFUSAL_CODE);
    expect(refusal.message).toContain("`settings` is not a parameter of memory_system_settings_set");
    expect(refusal.message).toContain("slug, threshold_files, threshold_minutes, enabled");
    expect(refusal.message).toContain("did not run");
  });

  it("names the parameter a misspelling most likely meant", () => {
    const refusal = refusalOf(() =>
      prepareCheckedToolArguments(WRITE_FILE, { path: "a.md", content: "x", workspcaeId: "ws-2" }),
    );
    expect(refusal.message).toContain(
      "`workspcaeId` is not a parameter of workspace_write_file; did you mean `workspaceId`?",
    );
  });

  it("reports a schema failure beside an unknown parameter", () => {
    const refusal = refusalOf(() => prepareCheckedToolArguments(SETTINGS_SET, { slug: ["team"], settings: {} }));
    expect(refusal.message).toContain("`settings`");
    expect(refusal.message).toContain("Also:");
    expect(refusal.message).toContain("slug");
  });

  it("says so when the tool takes no parameters", () => {
    const refusal = refusalOf(() =>
      prepareCheckedToolArguments(
        { name: "project_list", parameters: { type: "object", properties: {} } },
        { all: true },
      ),
    );
    expect(refusal.message).toContain("`all` is not a parameter of project_list.\nproject_list takes no parameters.");
  });

  it("reads another spelling of a declared parameter as that parameter", () => {
    const prepared = prepareCheckedToolArguments(WRITE_FILE, {
      path: "a.md",
      content: "x",
      workspace_id: "ws-2",
    });
    expect(prepared).toEqual({ path: "a.md", content: "x", workspaceId: "ws-2" });
    expect(prepareCheckedToolArguments(SETTINGS_SET, { slug: "team", thresholdFiles: 3 })).toEqual({
      slug: "team",
      threshold_files: 3,
    });
  });

  it("refuses the other spelling when the declared one is there too", () => {
    const refusal = refusalOf(() =>
      prepareCheckedToolArguments(WRITE_FILE, {
        path: "a.md",
        content: "x",
        workspaceId: "ws-1",
        workspace_id: "ws-2",
      }),
    );
    expect(refusal.message).toContain(
      "`workspace_id` is not a parameter of workspace_write_file; did you mean `workspaceId`?",
    );
  });

  it("checks what the tool's own preparation made of the call", () => {
    const tool = {
      ...WRITE_FILE,
      prepareArguments: (args: unknown) => {
        const { file_path, ...rest } = args as Record<string, unknown>;
        return file_path === undefined ? rest : { ...rest, path: file_path };
      },
    };
    expect(prepareCheckedToolArguments(tool, { file_path: "a.md", content: "x" })).toEqual({
      path: "a.md",
      content: "x",
    });
  });

  it("reads values sent as text as their fields' types after the preparation and the spelling, for a TypeBox schema", () => {
    const tool = {
      name: "memory_system_settings_set",
      parameters: Type.Object({
        slug: Type.String(),
        thresholdFiles: Type.Optional(Type.Integer({ minimum: 1 })),
        enabled: Type.Optional(Type.Boolean()),
      }),
      prepareArguments: (args: unknown) => {
        const { on, ...rest } = args as Record<string, unknown>;
        return on === undefined ? rest : { ...rest, enabled: on };
      },
    };

    expect(prepareCheckedToolArguments(tool, { slug: "team", threshold_files: "4", on: "TRUE" })).toEqual({
      slug: "team",
      thresholdFiles: 4,
      enabled: true,
    });
  });

  it("returns the call itself when there was nothing to read, which the runner relies on", () => {
    const tool = {
      name: "memory_system_settings_set",
      parameters: Type.Object({ slug: Type.String(), on: Type.Boolean() }),
    };
    const args = { slug: "team", on: true };

    expect(prepareCheckedToolArguments(tool, args)).toBe(args);
  });
});

describe("a ref written before the rename", () => {
  // oc_vault's ref parameter and flowdown_check_capabilities' credentials, as
  // the tools declare them: `provider` is the constant `player-one`.
  const VAULT_TOOL = {
    name: "oc_vault",
    parameters: {
      type: "object",
      required: ["action"],
      properties: { action: { type: "string" }, ref: VAULT_REF_SCHEMA },
    },
  };
  const CAPABILITIES_TOOL = {
    name: "flowdown_check_capabilities",
    parameters: {
      type: "object",
      properties: { credentials: { type: "array", items: FlowdownCredentialIdentitySchema } },
    },
  };

  it("is read under player-one, so the schema that wants player-one takes it", () => {
    for (const provider of ["easy", "openclaw"]) {
      const call = { action: "use", ref: { source: "vault", provider, id: "item-1" } };
      expect(prepareCheckedToolArguments(VAULT_TOOL, call)).toEqual({
        action: "use",
        ref: { source: "vault", provider: "player-one", id: "item-1" },
      });
      // The caller's object is never edited.
      expect(call.ref.provider).toBe(provider);
    }
  });

  it("is read at any depth, with a renamed connection adapter", () => {
    expect(
      prepareCheckedToolArguments(CAPABILITIES_TOOL, {
        credentials: [
          {
            name: "calendar",
            connectionRef: { source: "connection", provider: "easy", adapter: "google-workspace", id: "c-1" },
            capability: "calendar",
          },
          {
            name: "probe",
            connectionRef: { source: "connection", provider: "openclaw", adapter: "easy-test-service", id: "c-2" },
            capability: "probe",
          },
        ],
      }),
    ).toEqual({
      credentials: [
        {
          name: "calendar",
          connectionRef: { source: "connection", provider: "player-one", adapter: "google-workspace", id: "c-1" },
          capability: "calendar",
        },
        {
          name: "probe",
          connectionRef: {
            source: "connection",
            provider: "player-one",
            adapter: "player-one-test-service",
            id: "c-2",
          },
          capability: "probe",
        },
      ],
    });
  });

  it("happens before the tool's own preparation, which sees the current spelling", () => {
    const seen: unknown[] = [];
    const tool = {
      ...VAULT_TOOL,
      prepareArguments: (args: unknown) => {
        seen.push(args);
        return args;
      },
    };
    prepareCheckedToolArguments(tool, { action: "use", ref: { source: "vault", provider: "easy", id: "item-1" } });
    expect(seen).toEqual([{ action: "use", ref: { source: "vault", provider: "player-one", id: "item-1" } }]);
  });

  it("is read inside JSON text too, once the text is an object", () => {
    for (const provider of ["easy", "openclaw"]) {
      const sent = JSON.stringify({ source: "vault", provider, id: "item-1" });
      expect(prepareCheckedToolArguments(VAULT_TOOL, { action: "use", ref: sent })).toEqual({
        action: "use",
        ref: { source: "vault", provider: "player-one", id: "item-1" },
      });
    }
    const never = JSON.stringify({ source: "vault", provider: "acme", id: "item-1" });
    expect(refusalOf(() => prepareCheckedToolArguments(VAULT_TOOL, { action: "use", ref: never })).code).toBe(
      TOOL_ARGUMENT_REFUSAL_CODE,
    );
  });

  it("keeps the schema strict for a provider that was never ours, and for a shape that is not a ref", () => {
    const unknown = refusalOf(() =>
      prepareCheckedToolArguments(VAULT_TOOL, { action: "use", ref: { source: "vault", provider: "acme", id: "i" } }),
    );
    expect(unknown.code).toBe(TOOL_ARGUMENT_REFUSAL_CODE);
    expect(unknown.message).toContain("provider");
    const extraKey = refusalOf(() =>
      prepareCheckedToolArguments(VAULT_TOOL, {
        action: "use",
        ref: { source: "vault", provider: "easy", id: "i", note: "x" },
      }),
    );
    expect(extraKey.code).toBe(TOOL_ARGUMENT_REFUSAL_CODE);
  });

  it("returns the call itself when it holds nothing to read", () => {
    const call = { action: "use", ref: { source: "vault", provider: "player-one", id: "item-1" } };
    expect(readLegacyRefsInToolArguments("oc_vault", call)).toBe(call);
    const env = { source: "env", provider: "easy", id: "EASY_KEY" };
    expect(readLegacyRefsInToolArguments("oc_vault", env)).toBe(env);
    expect(readLegacyRefsInToolArguments("oc_vault", "easy")).toBe("easy");
  });
});

describe("schemas that take free-form keys", () => {
  it("leaves additionalProperties, patternProperties and property-less schemas alone", () => {
    expect(declaredParameterNames({ type: "object", properties: { a: {} }, additionalProperties: true })).toBeNull();
    expect(
      declaredParameterNames({ type: "object", properties: { a: {} }, additionalProperties: { type: "string" } }),
    ).toBeNull();
    expect(declaredParameterNames({ type: "object", patternProperties: { "^x": {} } })).toBeNull();
    expect(declaredParameterNames({ type: "object" })).toBeNull();
    expect(
      findUnknownParameters({ type: "object", properties: { a: {} }, additionalProperties: true }, { b: 1 }),
    ).toEqual([]);
  });

  it("reads names from union branches and lets a free-form branch open the schema", () => {
    expect(
      declaredParameterNames({
        type: "object",
        properties: { action: { type: "string" } },
        anyOf: [{ required: ["action"] }, { properties: { query: { type: "string" } } }],
      })?.toSorted(),
    ).toEqual(["action", "query"]);
    expect(
      declaredParameterNames({
        anyOf: [
          { type: "object", properties: { a: {} } },
          { type: "object", additionalProperties: true },
        ],
      }),
    ).toBeNull();
  });

  it("does not rename into a free-form schema", () => {
    const schema = { type: "object", properties: { workspaceId: {} }, additionalProperties: true };
    const args = { workspace_id: "ws-2" };
    expect(canonicaliseParameterSpellings(schema, args)).toBe(args);
  });
});

describe("nearestParameterName", () => {
  it("matches case and separators first, then short typos", () => {
    expect(nearestParameterName("WORKSPACE-ID", ["path", "workspaceId"])).toBe("workspaceId");
    expect(nearestParameterName("qeury", ["query", "brief"])).toBe("query");
    expect(nearestParameterName("settings", ["slug", "enabled", "threshold_files"])).toBeUndefined();
  });
});
