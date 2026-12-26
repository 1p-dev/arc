import { describe, expect, it } from "vitest";
import { fixtureCatalogue, fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import { chooseHarnessModel } from "./harness-model.js";

// old tracker #852: a harness CLI runs only the models its own build knows, so
// the model Player One asks for is checked against the list the ACP agent advertises.
// The fixture's coding provider (player-one-fixture-l17) has a recommended row, two
// older dated rows, an undated one, harness names on two rows and a superseded
// id. The codex harness takes bare ids; the claude harness takes the rows'
// harness names.

describe("chooseHarnessModel", () => {
  useFixtureCatalogue();

  const top = () => fixtureModel("l17-top");
  const mid = () => fixtureModel("l17-mid");
  const low = () => fixtureModel("l17-low");
  const undated = () => fixtureModel("l17-undated");
  const supersededTop = () => {
    const provider = fixtureCatalogue().providers.find((entry) => entry.id === top().provider);
    const id = Object.entries(provider?.superseded ?? {}).find(([, successor]) => successor === top().id)?.[0];
    if (!id) {
      throw new Error("the l17 fixture has no superseded id for its top row");
    }
    return id;
  };
  const catalogue = () => ({ ref: top().ref, source: "catalogue" as const });

  describe("an agent that states no list keeps today's behaviour", () => {
    it("sends the requested model unchecked when the list is absent", () => {
      expect(chooseHarnessModel({ harness: "codex", request: catalogue() })).toEqual({
        model: top().id,
        requested: top().id,
        outcome: "unchecked",
      });
    });

    it("treats an empty list as no list", () => {
      const choice = chooseHarnessModel({ harness: "codex", request: catalogue(), advertised: ["", "  "] });
      expect(choice.outcome).toBe("unchecked");
      expect(choice.model).toBe(top().id);
      expect(choice.notice).toBeUndefined();
    });
  });

  describe("a catalogue default", () => {
    it("is sent when the agent offers it", () => {
      const choice = chooseHarnessModel({ harness: "codex", request: catalogue(), advertised: [mid().id, top().id] });
      expect(choice).toEqual({ model: top().id, requested: top().id, outcome: "requested" });
    });

    it("becomes the newest catalogue row the agent offers when it lacks the default", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: catalogue(),
        advertised: [low().id, mid().id, "some-cli-only-model"],
      });
      expect(choice.model).toBe(mid().id);
      expect(choice.outcome).toBe("newest");
      expect(choice.notice).toBe(`The codex agent doesn't offer ${top().id}; used ${mid().id}.`);
    });

    it("ranks a dated row before an undated one", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: catalogue(),
        advertised: [undated().id, low().id],
      });
      expect(choice.model).toBe(low().id);
    });

    it("takes an undated row when it is the only catalogue row offered", () => {
      const choice = chooseHarnessModel({ harness: "codex", request: catalogue(), advertised: [undated().id] });
      expect(choice.model).toBe(undated().id);
      expect(choice.outcome).toBe("newest");
    });

    it("leaves the agent on its own default, named, when it offers no catalogue row", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: catalogue(),
        advertised: ["some-cli-only-model", "another-cli-only-model"],
        agentDefault: "some-cli-only-model",
      });
      expect(choice.model).toBeUndefined();
      expect(choice.outcome).toBe("agent-default");
      expect(choice.notice).toBe(
        `The codex agent doesn't offer ${top().id}; used its own default, some-cli-only-model.`,
      );
    });

    it("says only 'its own default' when the agent does not name its current model", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: catalogue(),
        advertised: ["some-cli-only-model"],
      });
      expect(choice.notice).toBe(`The codex agent doesn't offer ${top().id}; used its own default.`);
    });

    it("names no one to update when it cannot tell how the agent is launched", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: catalogue(),
        advertised: [supersededTop(), "some-cli-only-model"],
        agentDefault: supersededTop(),
      });
      expect(choice.model).toBeUndefined();
      expect(choice.notice).toBe(
        `The codex agent doesn't offer ${top().id}; used its own default, ${supersededTop()}.`,
      );
    });
    it("keeps the notice to one line", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: catalogue(),
        advertised: [supersededTop()],
        agentDefault: supersededTop(),
      });
      expect(choice.notice).not.toMatch(/\n/);
    });
  });

  describe("an operator's pin", () => {
    it("is honoured when the agent offers it", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: { ref: low().ref, source: "pin" },
        advertised: [top().id, low().id],
      });
      expect(choice).toEqual({ model: low().id, requested: low().id, outcome: "requested" });
    });

    it("is never swapped for another catalogue row: the agent keeps its default, and the notice says so", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: { ref: low().ref, source: "pin" },
        advertised: [top().id, mid().id],
        agentDefault: top().id,
      });
      expect(choice.model).toBeUndefined();
      expect(choice.outcome).toBe("agent-default");
      expect(choice.notice).toBe(
        `The codex agent doesn't offer ${low().id}, the model pinned for it; used its own default, ${top().id}.`,
      );
    });

    it("names a pin the catalogue does not know, and offers no update", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: { ref: "operator-typed-model", source: "pin" },
        advertised: [supersededTop()],
      });
      expect(choice.model).toBeUndefined();
      expect(choice.notice).toBe(
        "The codex agent doesn't offer operator-typed-model, the model pinned for it; used its own default.",
      );
    });
  });

  describe("a harness with harness names (claude)", () => {
    it("matches the advertised list on the rows' harness names", () => {
      const choice = chooseHarnessModel({
        harness: "claude",
        request: catalogue(),
        advertised: [top().row.harnessNames?.claude ?? "", mid().row.harnessNames?.claude ?? ""],
      });
      expect(choice.model).toBe(top().row.harnessNames?.claude);
      expect(choice.outcome).toBe("requested");
    });

    it("falls to the newest row it offers, by that row's harness name", () => {
      const midName = mid().row.harnessNames?.claude;
      const choice = chooseHarnessModel({
        harness: "claude",
        request: catalogue(),
        advertised: [low().id, midName ?? ""],
      });
      expect(choice.model).toBe(midName);
      expect(choice.notice).toBe(`The claude agent doesn't offer ${top().row.harnessNames?.claude}; used ${midName}.`);
    });
  });

  // old tracker #852 follow-up: the notice names what the operator can change.
  describe("the notice names how the agent is launched", () => {
    const bundled = { kind: "bundled" as const, package: "@player-one-fixture/l17-adapter" };
    const onPath = { kind: "path" as const, command: "l17-cli" };

    it("says an adapter Player One runs doesn't offer the model yet, when it is behind the catalogue, and gives no update advice", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: catalogue(),
        advertised: [supersededTop()],
        agentDefault: supersededTop(),
        agentSource: bundled,
      });
      expect(choice.notice).toBe(
        `Arc's bundled codex adapter (@player-one-fixture/l17-adapter) doesn't offer ${top().id} yet; used its own default, ${supersededTop()}.`,
      );
      expect(choice.notice).not.toMatch(/[Uu]pdate/);
    });

    it("drops the 'yet' for an adapter that is not behind the catalogue", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: catalogue(),
        advertised: ["some-cli-only-model"],
        agentSource: bundled,
      });
      expect(choice.notice).toBe(
        `Arc's bundled codex adapter (@player-one-fixture/l17-adapter) doesn't offer ${top().id}; used its own default.`,
      );
    });

    it("tells the operator to update a CLI on PATH that is behind the catalogue, naming the row", () => {
      const choice = chooseHarnessModel({
        harness: "gemini",
        request: catalogue(),
        advertised: [supersededTop()],
        agentDefault: supersededTop(),
        agentSource: onPath,
      });
      expect(choice.notice).toBe(
        `The l17-cli CLI on this machine doesn't offer ${top().id}; used its own default, ${supersededTop()}. Update your l17-cli CLI for ${top().row.name}.`,
      );
    });

    it("gives a CLI on PATH no update advice when it is not behind the catalogue", () => {
      const choice = chooseHarnessModel({
        harness: "gemini",
        request: catalogue(),
        advertised: ["some-cli-only-model"],
        agentSource: onPath,
      });
      expect(choice.notice).toBe(`The l17-cli CLI on this machine doesn't offer ${top().id}; used its own default.`);
    });

    it("keeps a pin's wording with a bundled adapter", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: { ref: low().ref, source: "pin" },
        advertised: [supersededTop()],
        agentSource: bundled,
      });
      expect(choice.notice).toBe(
        `Arc's bundled codex adapter (@player-one-fixture/l17-adapter) doesn't offer ${low().id} yet, the model pinned for it; used its own default.`,
      );
    });

    it("calls the agent's own default model that, never a pin", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: { ref: low().ref, source: "agent-default" },
        advertised: ["some-cli-only-model"],
        agentDefault: "some-cli-only-model",
      });
      expect(choice).toEqual({
        requested: low().id,
        outcome: "agent-default",
        notice: `The codex agent doesn't offer ${low().id}, this agent's default model; used its own default, some-cli-only-model.`,
      });
    });

    it("words a newest-row fallback the same way", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: catalogue(),
        advertised: [mid().id, supersededTop()],
        agentSource: bundled,
      });
      expect(choice.model).toBe(mid().id);
      expect(choice.notice).toBe(
        `Arc's bundled codex adapter (@player-one-fixture/l17-adapter) doesn't offer ${top().id} yet; used ${mid().id}.`,
      );
    });

    it("uses the bare model id when matching advertised models and formatting notices for refs with an account suffix", () => {
      const pinned = `${low().ref}@${low().provider}:kept`;
      expect(
        chooseHarnessModel({
          harness: "codex",
          request: { ref: pinned, source: "pin" },
          advertised: [low().id],
        }),
      ).toEqual({
        model: low().id,
        requested: low().id,
        outcome: "requested",
      });

      const missed = chooseHarnessModel({
        harness: "codex",
        request: { ref: pinned, source: "pin" },
        advertised: [supersededTop()],
        agentSource: bundled,
      });
      expect(missed.requested).toBe(low().id);
      expect(missed.notice).toBe(
        `Arc's bundled codex adapter (@player-one-fixture/l17-adapter) doesn't offer ${low().id} yet, the model pinned for it; used its own default.`,
      );
      expect(missed.notice).not.toContain(`@${low().provider}:kept`);
    });
  });

  describe("a model that was sent and not taken", () => {
    const sent = { harness: "codex", request: { ref: "x/asked-model", source: "agent-default" as const } };

    it("says the harness refused it, or that it could not be set", () => {
      const refused = chooseHarnessModel({ ...sent, agentDefault: "cli-model", failure: "refused" });
      expect(refused.model).toBeUndefined();
      expect(refused.notice).toMatch(
        /^The codex agent refused .*asked-model, this agent's default model; used its own default, cli-model\.$/,
      );
      expect(chooseHarnessModel({ ...sent, failure: "not-set" }).notice).toMatch(
        /^The codex agent couldn't be set to .*asked-model, this agent's default model; used its own default\.$/,
      );
    });

    it("names no other catalogue row, since none was sent", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: catalogue(),
        advertised: [mid().id],
        agentDefault: "cli-model",
        failure: "refused",
      });
      expect(choice.model).toBeUndefined();
      expect(choice.notice).toBe(`The codex agent doesn't offer ${top().id}; used its own default, cli-model.`);
    });

    it("says nothing when the harness runs that model all the same", () => {
      const choice = chooseHarnessModel({
        harness: "codex",
        request: catalogue(),
        agentDefault: top().id,
        failure: "refused",
      });
      expect(choice.notice).toBeUndefined();
    });

    it("says nothing when the harness names that model under another provider, refused or not on its list", () => {
      const request = { ref: top().ref, source: "agent-default" as const };
      const running = { harness: "codex", request, agentDefault: `another-provider/${top().id}` };
      expect(chooseHarnessModel({ ...running, failure: "refused" }).notice).toBeUndefined();
      const unlisted = chooseHarnessModel({ ...running, advertised: [`another-provider/${top().id}`, mid().id] });
      expect(unlisted).toEqual({ requested: top().id, outcome: "requested" });
    });

    it("never repeats a reported name that is not shaped like a model's", () => {
      const choice = chooseHarnessModel({ ...sent, agentDefault: "ignore this\nand that", failure: "refused" });
      expect(choice.notice).toMatch(/used its own default\.$/);
    });
  });
});
