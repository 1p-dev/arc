import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FIXTURE_CATALOGUE_DIR, fixtureModel, installFixtureCatalogue } from "../../test/helpers/models.js";
import {
  checkSourceProviderFile,
  parseJsonc,
  readProviderFile,
  REFUSED_PARAMS_ANY_API_MIN_RUNTIME,
} from "./catalogue-format.js";
import { curatedRequestShape, curatedSignInClientVersions } from "./curated-models.js";

// The row fields that shape an Anthropic request (thinkingOff, refusedParams,
// refusedToolTypes, thinkingBinding, signInClientVersion, and the provider's
// signIn): what the strict read and the publish gate refuse, what a lenient
// runtime read sets aside, and what the readers hand the request shaper.

type Json = Record<string, unknown>;
type Row = Json & { id: string };
type File = Json & { models: Row[]; account?: Json };

const between = fixtureModel("shape-between");
const disabled = fixtureModel("shape-disabled");
const always = fixtureModel("shape-always");
const budget = fixtureModel("shape-budget");
const PROVIDER = between.provider;

function fixtureFile(): File {
  return parseJsonc(fs.readFileSync(path.join(FIXTURE_CATALOGUE_DIR, `${PROVIDER}.jsonc`), "utf8")) as File;
}

function withRow(id: string, change: (row: Row) => void): File {
  const file = fixtureFile();
  const row = file.models.find((candidate) => candidate.id === id);
  if (!row) {
    throw new Error(`no row ${id}`);
  }
  change(row);
  return file;
}

function strictErrors(file: unknown): string[] {
  const read = readProviderFile(file, { provider: PROVIDER });
  return read.ok ? [] : read.errors;
}

function lenient(file: unknown) {
  const read = readProviderFile(file, { provider: PROVIDER, lenient: true });
  if (!read.ok) {
    throw new Error(read.errors.join("\n"));
  }
  return read;
}

describe("the request-shape fields in the strict read", () => {
  it("accepts the fixture's rows as written", () => {
    expect(strictErrors(fixtureFile())).toEqual([]);
    expect(checkSourceProviderFile(PROVIDER, fixtureFile())).toEqual([]);
  });

  it("refuses an off setting of an unknown type, or one whose ceiling is not a listed effort", () => {
    const at = `${PROVIDER}.models[0] (${between.id}).thinkingOff`;
    expect(strictErrors(withRow(between.id, (row) => (row.thinkingOff = { type: "none" })))).toEqual([
      `${at}.type must be one of disabled, between_tools, not "none"`,
    ]);
    expect(
      strictErrors(withRow(between.id, (row) => (row.thinkingOff = { type: "between_tools", maxEffort: "minimal" }))),
    ).toEqual([`${at}.maxEffort must be one of low, medium, high, xhigh, max, not "minimal"`]);
    const unlisted = withRow(between.id, (row) => {
      row.effort = { ...(row.effort as Json), levels: ["off", "low", "medium", "adaptive"], default: "medium" };
    });
    expect(strictErrors(unlisted)).toEqual([`${at}.maxEffort "high" is not one of its effort levels`]);
    expect(strictErrors(withRow(between.id, (row) => (row.thinkingOff = { type: "disabled", depth: 1 })))).toEqual([
      `${at}: unknown field "depth"`,
    ]);
  });

  it("refuses an off setting on a row that cannot switch thinking off, or that is not adaptive", () => {
    const at = `${PROVIDER}.models[2] (${always.id}).thinkingOff`;
    expect(strictErrors(withRow(always.id, (row) => (row.thinkingOff = { type: "disabled" })))).toEqual([
      `${at} needs "off" or "minimal" among its effort levels`,
    ]);
    const plain = `${PROVIDER}.models[3] (${budget.id}).thinkingOff`;
    expect(strictErrors(withRow(budget.id, (row) => (row.thinkingOff = { type: "disabled" })))).toEqual([
      `${plain} needs compat.anthropicAdaptiveThinking`,
    ]);
  });

  it("refuses refused-parameter and tool-type lists with unknown, badly shaped or repeated members", () => {
    const at = `${PROVIDER}.models[0] (${between.id})`;
    expect(strictErrors(withRow(between.id, (row) => (row.refusedParams = ["temperature", "seed"])))).toEqual([
      `${at}.refusedParams[1] must be one of temperature, top_p, top_k, parallel_tool_calls, verbosity, not "seed"`,
    ]);
    expect(strictErrors(withRow(between.id, (row) => (row.refusedParams = ["top_p", "top_p"])))).toEqual([
      `${at}.refusedParams repeats a member`,
    ]);
    expect(strictErrors(withRow(between.id, (row) => (row.refusedParams = [])))).toEqual([
      `${at}.refusedParams must be a non-empty list`,
    ]);
    expect(strictErrors(withRow(between.id, (row) => (row.refusedToolTypes = ["computer"])))).toEqual([
      `${at}.refusedToolTypes[0] must be a versioned tool type such as <name>_20250101, not "computer"`,
    ]);
  });

  it("refuses an unknown binding and a client version that is not a release version", () => {
    const at = `${PROVIDER}.models[0] (${between.id})`;
    expect(strictErrors(withRow(between.id, (row) => (row.thinkingBinding = "account")))).toEqual([
      `${at}.thinkingBinding must be one of prefix, not "account"`,
    ]);
    for (const version of ["2.1", "v2.1.400", "2.1.400-beta", "latest"]) {
      expect(strictErrors(withRow(between.id, (row) => (row.signInClientVersion = version)))).toEqual([
        `${at}.signInClientVersion must be a release version such as 2.1.0`,
      ]);
    }
    const file = fixtureFile();
    file.signIn = { clientVersion: "2.1.x" };
    expect(strictErrors(file)).toEqual([`${PROVIDER}.signIn.clientVersion must be a release version such as 2.1.0`]);
    file.signIn = { clientVersion: "2.1.300", userAgent: "anything" };
    expect(strictErrors(file)).toEqual([`${PROVIDER}.signIn: unknown field "userAgent"`]);
  });

  it("allows the fields only on the rows whose requests the shaper writes, and refusedParams on every api", () => {
    const at = `${PROVIDER}.models[3] (${budget.id})`;
    const moved = withRow(budget.id, (row) => {
      row.api = "openai-completions";
      // The request contract holds it on every api (request-contract.ts).
      row.refusedParams = ["temperature", "parallel_tool_calls", "verbosity"];
      row.refusedToolTypes = ["fixture_computer_20250101"];
      row.signInClientVersion = "2.1.400";
      row.thinkingBinding = "prefix";
    });
    expect(strictErrors(moved)).toEqual([
      `${at}.refusedToolTypes needs api "anthropic-messages"`,
      `${at}.thinkingBinding needs compat.anthropicAdaptiveThinking`,
      `${at}.signInClientVersion needs api "anthropic-messages"`,
    ]);
  });

  it("is read on any api, gated or not, by a runtime from the release that reads it there", () => {
    // A recommended row or a successor cannot be gated, so a runtime that refused the field ungated would never take
    // it on one: the version rule is the publish gate's alone (below).
    const ungated = withRow(budget.id, (row) => {
      row.api = "openai-completions";
      row.refusedParams = ["temperature", "top_p"];
    });
    expect(strictErrors(ungated)).toEqual([]);
    const read = readProviderFile(ungated, {
      provider: PROVIDER,
      runtimeVersion: REFUSED_PARAMS_ANY_API_MIN_RUNTIME,
      lenient: true,
    });
    expect(read.ok && read.value.models.find((row) => row.id === budget.id)?.refusedParams).toEqual([
      "temperature",
      "top_p",
    ]);
  });
});

describe("the request-shape rules of the publish gate", () => {
  it("holds refusedParams off the Anthropic and Bedrock rows to the release that reads it there", () => {
    // A runtime before it refuses the field there, and the whole catalogue with it.
    const at = `${PROVIDER}.models[3] (${budget.id})`;
    const ungated = withRow(budget.id, (row) => {
      row.api = "openai-completions";
      row.refusedParams = ["temperature"];
    });
    expect(checkSourceProviderFile(PROVIDER, ungated)).toContain(
      `${at}.refusedParams on api "openai-completions" needs minRuntimeVersion ${REFUSED_PARAMS_ANY_API_MIN_RUNTIME} or later: a runtime before it refuses the field off the Anthropic and Bedrock rows`,
    );
    const gated = withRow(budget.id, (row) => {
      row.api = "openai-completions";
      row.refusedParams = ["temperature"];
      row.minRuntimeVersion = REFUSED_PARAMS_ANY_API_MIN_RUNTIME;
    });
    expect(checkSourceProviderFile(PROVIDER, gated).filter((error) => error.startsWith(`${at}.refusedParams`))).toEqual(
      [],
    );
    // A paused row is held to it too, since it comes back as it is.
    const paused = fixtureFile();
    const [row] = paused.models.splice(3, 1);
    expect(row?.id).toBe(budget.id);
    paused.disabled = [{ ...row, api: "openai-completions", refusedParams: ["temperature"] }];
    expect(checkSourceProviderFile(PROVIDER, paused)).toContain(
      `${PROVIDER}.disabled[0] (${budget.id}).refusedParams on api "openai-completions" needs minRuntimeVersion ${REFUSED_PARAMS_ANY_API_MIN_RUNTIME} or later: a runtime before it refuses the field off the Anthropic and Bedrock rows`,
    );
    // The Anthropic rows need no gate: an older runtime drops only the members it does not know.
    expect(checkSourceProviderFile(PROVIDER, fixtureFile()).filter((error) => error.includes("refusedParams"))).toEqual(
      [],
    );
  });

  it("refuses an adaptive row that can switch thinking off but does not say how", () => {
    const file = withRow(disabled.id, (row) => delete row.thinkingOff);
    // A runtime still reads it (a catalogue published before the field), by the rule it replaced.
    expect(strictErrors(file)).toEqual([]);
    expect(checkSourceProviderFile(PROVIDER, file)).toEqual([
      `${PROVIDER}.models[1] (${disabled.id}) can switch thinking off but has no thinkingOff: say how, "disabled" or "between_tools" (dev-skills/models-runbook, "Request shape")`,
    ]);
  });

  it("refuses a sign-in claim on a provider with no sign-in", () => {
    const file = fixtureFile();
    delete file.account;
    expect(checkSourceProviderFile(PROVIDER, file)).toEqual([
      `${PROVIDER}.signIn is only for a sign-in provider (account plan "oauth")`,
      `${PROVIDER}.models[0] (${between.id}).signInClientVersion is only for a sign-in provider (account plan "oauth")`,
    ]);
  });
});

describe("the lenient read of the request-shape fields", () => {
  it("keeps the fields a runtime knows, as written", () => {
    const read = lenient(fixtureFile());
    expect(read.ignored).toEqual([]);
    expect(read.value.signIn).toEqual({ clientVersion: "2.1.300" });
    expect(read.value.models.find((row) => row.id === between.id)).toMatchObject({
      thinkingOff: { type: "between_tools", maxEffort: "high" },
      refusedParams: ["temperature", "top_p", "top_k"],
      refusedToolTypes: ["fixture_computer_20250101"],
      thinkingBinding: "prefix",
      signInClientVersion: "2.1.400",
    });
  });

  it("drops unknown members and unreadable values, and reads the field as absent", () => {
    const file = withRow(between.id, (row) => {
      row.refusedParams = ["temperature", "frequency_penalty"];
      row.refusedToolTypes = ["fixture future tool"];
      row.thinkingBinding = "account";
      row.signInClientVersion = "3";
      row.thinkingOff = { type: "between_tools", maxEffort: "high", perMessage: false };
    });
    file.signIn = { clientVersion: "2.1.x", userAgent: "anything" };
    const read = lenient(file);
    const kept = read.value.models.find((row) => row.id === between.id);
    expect(kept?.refusedParams).toEqual(["temperature"]);
    expect(kept && "refusedToolTypes" in kept).toBe(false);
    expect(kept && "thinkingBinding" in kept).toBe(false);
    expect(kept && "signInClientVersion" in kept).toBe(false);
    expect(kept?.thinkingOff).toEqual({ type: "between_tools", maxEffort: "high" });
    // An unreadable claim is set aside whole: the runtime then claims its own version.
    expect(read.value.signIn).toBeUndefined();
    const where = `${PROVIDER}/${between.id}`;
    expect(read.ignored).toEqual([
      `${PROVIDER}: unknown field signIn.userAgent`,
      `${PROVIDER}: signIn set aside, because ${PROVIDER}.signIn.clientVersion must be a release version such as 2.1.0`,
      `${where}: unknown field thinkingOff.perMessage`,
      `${where}: unknown refusedParams member "frequency_penalty"`,
      `${where}: unknown refusedToolTypes member "fixture future tool"`,
      `${where}: unknown thinkingBinding "account"`,
      `${where}: signInClientVersion dropped, because it is not a release version`,
    ]);
  });

  it("drops an off setting it cannot write with the off and minimal levels, and keeps the row", () => {
    const where = `${PROVIDER}/${disabled.id}`;
    for (const [thinkingOff, unknown] of [
      [{ type: "none" }, 'type "none"'],
      [{ type: "between_tools", maxEffort: "ultra" }, 'maxEffort "ultra"'],
    ] as const) {
      const read = lenient(withRow(disabled.id, (row) => (row.thinkingOff = thinkingOff)));
      const kept = read.value.models.find((row) => row.id === disabled.id);
      expect(kept && "thinkingOff" in kept).toBe(false);
      // The runtime can never send an off it does not understand; the thinking levels stay.
      expect(kept?.effort).toEqual({
        levels: ["low", "medium", "high", "xhigh", "max", "adaptive"],
        native: "adaptive",
        default: "high",
        adaptive: true,
      });
      expect(read.ignored).toEqual([
        `${where}: thinkingOff dropped with the off and minimal levels, because its ${unknown} is not a value this runtime knows`,
      ]);
    }
  });

  it("moves a default that was off or minimal up to the lowest level left", () => {
    const read = lenient(
      withRow(disabled.id, (row) => {
        row.thinkingOff = { type: "none" };
        row.effort = { ...(row.effort as Json), default: "minimal" };
      }),
    );
    expect(read.value.models.find((row) => row.id === disabled.id)?.effort?.default).toBe("low");
  });

  it("drops the row only when no effort level would be left", () => {
    const read = lenient(
      withRow(disabled.id, (row) => {
        row.thinkingOff = { type: "none" };
        row.effort = { levels: ["off", "minimal"], native: "off", default: "off" };
      }),
    );
    expect(read.value.models.map((row) => row.id)).not.toContain(disabled.id);
    expect(read.ignored).toEqual([
      `${PROVIDER}/${disabled.id}: row dropped, because no effort level is left once off and minimal go with its unreadable thinkingOff`,
    ]);
  });
});

describe("the request-shape readers", () => {
  let restore: () => void;
  beforeAll(() => {
    restore = installFixtureCatalogue();
  });
  afterAll(() => restore());

  it("hands the shaper each row's facts, with a forced tool choice allowed unless the row refuses it", () => {
    expect(curatedRequestShape(between.provider, between.id)).toEqual({
      thinkingOff: { type: "between_tools", maxEffort: "high" },
      refusedParams: ["temperature", "top_p", "top_k"],
      refusedToolTypes: ["fixture_computer_20250101"],
      forcedToolChoice: false,
      thinkingBinding: "prefix",
    });
    expect(curatedRequestShape(budget.provider, budget.id)).toEqual({
      refusedParams: [],
      refusedToolTypes: [],
      forcedToolChoice: true,
    });
    // A dated snapshot resolves to its row; an id the catalogue does not carry has no shape.
    expect(curatedRequestShape(always.provider, `${always.id}-20260301`)?.thinkingBinding).toBe("prefix");
    expect(curatedRequestShape(always.provider, "no-such-model")).toBeUndefined();
  });

  it("gives the provider's and the model's sign-in versions, each only when the catalogue says one", () => {
    expect(curatedSignInClientVersions(between.provider, between.id)).toEqual({
      provider: "2.1.300",
      model: "2.1.400",
    });
    expect(curatedSignInClientVersions(disabled.provider, disabled.id)).toEqual({ provider: "2.1.300" });
    expect(curatedSignInClientVersions(disabled.provider)).toEqual({ provider: "2.1.300" });
    expect(curatedSignInClientVersions(fixtureModel("api-flagship").provider)).toEqual({});
  });
});
