import { describe, expect, it } from "vitest";
import {
  fixtureDisabled,
  fixtureModel,
  fixtureRemoved,
  fixtureSuperseded,
  realCatalogue,
  useFixtureCatalogue,
} from "../../test/helpers/models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { collectModelHygieneFindings, type SecurityAuditFinding } from "./audit-extra.sync.js";

// The model hygiene check reads the catalogue's own grades: a configured model
// on a curated provider is flagged when the catalogue no longer carries it, or
// when an agent's primary runs on a row graded limited or unsupported for
// agentic work. A provider the catalogue does not curate gets no verdict, only
// one note that its models are not graded. No model is named here: every row
// comes from the catalogue by role, or from the fixture.

function withPrimary(model: string): PlayerOneConfig {
  return { agents: { defaults: { model: { primary: model } } } };
}

function finding(findings: SecurityAuditFinding[], checkId: string): SecurityAuditFinding | undefined {
  return findings.find((entry) => entry.checkId === checkId);
}

describe("collectModelHygieneFindings, on the fixture", () => {
  useFixtureCatalogue();

  it("says nothing about a current row graded native for agentic work", () => {
    const flagship = fixtureModel("api-flagship");
    expect(collectModelHygieneFindings(withPrimary(flagship.ref))).toEqual([]);
  });

  it("flags a withdrawn, a paused and an unknown model on a curated provider", () => {
    const removed = fixtureRemoved();
    const disabled = fixtureDisabled();
    const unknown = `${fixtureModel("api-flagship").provider}/no-such-model`;
    const findings = collectModelHygieneFindings({
      agents: {
        defaults: { model: { primary: removed.ref, fallbacks: [disabled.ref, unknown] } },
      },
    });

    const notCurrent = finding(findings, "models.not_current");
    expect(notCurrent?.severity).toBe("warn");
    expect(notCurrent?.detail).toContain(`${removed.ref} (withdrawn by its provider)`);
    expect(notCurrent?.detail).toContain(`${disabled.ref} (paused in the catalogue)`);
    expect(notCurrent?.detail).toContain(`${unknown} (not in the catalogue) @ agents.defaults.model.fallbacks`);
    // A model the catalogue does not carry has no grade: it is not also called weak.
    expect(finding(findings, "models.weak_tier")).toBeUndefined();
  });

  it("flags an agent's primary on a row graded limited for agentic work", () => {
    const mini = fixtureModel("api-mini");
    expect(mini.row.capabilities?.agentic).toBe("limited");
    const findings = collectModelHygieneFindings({
      agents: {
        defaults: { model: { primary: mini.ref } },
        list: [
          { id: "helper", model: mini.ref },
          { id: "writer", model: { primary: mini.ref } },
        ],
      },
    });

    const weak = finding(findings, "models.weak_tier");
    expect(weak?.severity).toBe("warn");
    expect(weak?.detail).toContain(`${mini.ref} (agentic: limited) @ agents.defaults.model.primary`);
    expect(weak?.detail).toContain(`@ agents.list.helper.model\n`);
    expect(weak?.detail).toContain(`@ agents.list.writer.model.primary`);
  });

  it("lets a limited row serve as a fallback or an image model", () => {
    const flagship = fixtureModel("api-flagship");
    const mini = fixtureModel("api-mini");
    const findings = collectModelHygieneFindings({
      agents: {
        defaults: {
          model: { primary: flagship.ref, fallbacks: [mini.ref] },
          imageModel: { primary: mini.ref },
        },
      },
    });

    expect(findings).toEqual([]);
  });

  it("grades a superseded id by the successor it runs on", () => {
    const superseded = fixtureSuperseded();
    expect(collectModelHygieneFindings(withPrimary(superseded.ref))).toEqual([]);
  });

  it("reads a dated snapshot and a bare alias as the row they name", () => {
    const flagship = fixtureModel("l2-flagship");
    const findings = collectModelHygieneFindings({
      agents: {
        defaults: { model: { primary: `${flagship.ref}-20260301`, fallbacks: [flagship.row.alias ?? ""] } },
      },
    });

    expect(findings).toEqual([]);
  });

  it("grades a bare id that one curated provider carries", () => {
    const describer = fixtureModel("l2-describer");
    const weak = finding(collectModelHygieneFindings(withPrimary(describer.id)), "models.weak_tier");
    expect(weak?.detail).toContain(`${describer.id} (agentic: limited)`);
  });

  it("gives an uncurated provider no verdict, and says so once", () => {
    const findings = collectModelHygieneFindings({
      agents: {
        defaults: { model: { primary: "custom-proxy/some-model", fallbacks: ["custom-proxy/other-model"] } },
      },
    });

    expect(findings.map((entry) => entry.checkId)).toEqual(["models.ungraded"]);
    const ungraded = finding(findings, "models.ungraded");
    expect(ungraded?.severity).toBe("info");
    expect(ungraded?.detail).toContain("- custom-proxy/some-model @ agents.defaults.model.primary");
    expect(ungraded?.detail).toContain("- custom-proxy/other-model @ agents.defaults.model.fallbacks");
  });

  it("gives a bare name no curated provider carries no verdict either", () => {
    const findings = collectModelHygieneFindings(withPrimary("some-local-model"));
    expect(findings.map((entry) => entry.checkId)).toEqual(["models.ungraded"]);
  });
});

describe("collectModelHygieneFindings, on the real catalogue", () => {
  it("says nothing about a row graded native for agentic work", () => {
    const agentic = realCatalogue.withCapability("agentic", "native");
    expect(collectModelHygieneFindings(withPrimary(agentic.ref))).toEqual([]);
  });

  it("flags an agent's primary on a row graded limited for agentic work", () => {
    const limited = realCatalogue.withCapability("agentic", "limited");
    const weak = finding(collectModelHygieneFindings(withPrimary(limited.ref)), "models.weak_tier");
    expect(weak?.detail).toContain(`${limited.ref} (agentic: limited)`);
  });

  it("flags a curated provider's model the catalogue has no row for", () => {
    // The first provider that serves chat: the index's first may carry only a kind block.
    const provider = realCatalogue.chatProviders()[0];
    const findings = collectModelHygieneFindings(withPrimary(`${provider}/no-such-model`));
    expect(finding(findings, "models.not_current")?.detail).toContain("(not in the catalogue)");
  });
});
