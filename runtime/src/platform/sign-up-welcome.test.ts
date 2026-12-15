import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildOnboardingKickoffText } from "./onboarding-kickoff.js";
import {
  PlayerOneAdminApiError,
  type PlayerOneAdminClient,
  type SignUpWelcomeResponse,
} from "./player-one-admin/client.js";
import {
  applySignUpWelcome,
  resetSignUpWelcomeForTests,
  SIGN_UP_WELCOME_SECTION,
  signUpWelcomeNotes,
  syncSignUpWelcome,
  type SignUpWelcomeCard,
} from "./sign-up-welcome.js";
import { isOnlySignUpWelcomeNotes } from "./sign-up-welcome-section.js";

const MILA: SignUpWelcomeResponse = {
  callMe: "  Mila  ",
  interests: ["coding", "automation", "business"],
  teamSize: "small",
  teamName: "Acme Robotics",
  answeredAt: "2026-12-15T00:39:34.058Z",
};

function fakeCard(initial: { name?: string; notes?: string } = {}) {
  const state = { name: initial.name, notes: initial.notes ?? "", revision: 0, writes: 0 };
  const card: SignUpWelcomeCard = {
    read: () => ({ name: state.name, notes: state.notes, revision: String(state.revision) }),
    setName: (name) => {
      state.name = name;
    },
    writeNotes: (notes, revision) => {
      expect(revision).toBe(String(state.revision));
      state.notes = notes;
      state.revision += 1;
      state.writes += 1;
    },
  };
  return { card, state };
}

function fakeClient(answer: () => Promise<SignUpWelcomeResponse | null>): PlayerOneAdminClient {
  return { getSignUpWelcome: answer } as unknown as PlayerOneAdminClient;
}

describe("signUpWelcomeNotes", () => {
  it("says what they want a hand with and who it is for, in plain sentences", () => {
    expect(signUpWelcomeNotes(MILA)).toBe(
      [
        "- Wants a hand with coding, automating work and running a business.",
        "- Uses Player One with a small team (2 to 10 people), called Acme Robotics.",
        "",
        "They picked these from a short list while this instance was being built. Use them to suggest where to start, and ask before assuming more.",
      ].join("\n"),
    );
  });

  it("tells just exploring apart from something to help with, and drops ids it does not know", () => {
    const notes = signUpWelcomeNotes({ ...MILA, interests: ["exploring", "juggling"], teamSize: "solo", teamName: null });
    expect(notes).toContain("- Is just exploring for now.");
    expect(notes).toContain("- Uses Player One on their own.");
    expect(notes).not.toContain("juggling");
  });

  it("has nothing to say for a name alone", () => {
    expect(signUpWelcomeNotes({ ...MILA, interests: [], teamSize: null })).toBeUndefined();
  });
});

describe("applySignUpWelcome", () => {
  it("names a card that has the placeholder and adds the section", () => {
    const { card, state } = fakeCard();
    expect(applySignUpWelcome(MILA, card)).toEqual({ named: true, noted: true });
    expect(state.name).toBe("Mila");
    expect(state.notes.startsWith(`## ${SIGN_UP_WELCOME_SECTION}\n\n- Wants a hand with coding`)).toBe(true);
  });

  it("keeps a name the operator already gave and adds the section after their notes", () => {
    const { card, state } = fakeCard({ name: "Mila N.", notes: "# About\n\nPrefers short replies." });
    expect(applySignUpWelcome(MILA, card)).toEqual({ named: false, noted: true });
    expect(state.name).toBe("Mila N.");
    expect(state.notes.startsWith("# About\n\nPrefers short replies.\n\n## From their sign-up")).toBe(true);
  });

  it("never adds the section twice", () => {
    const { card, state } = fakeCard();
    applySignUpWelcome(MILA, card);
    applySignUpWelcome(MILA, card);
    expect(state.writes).toBe(1);
  });
});

describe("isOnlySignUpWelcomeNotes", () => {
  it("is true only for notes nobody but the sign-up wrote", () => {
    const { card, state } = fakeCard();
    applySignUpWelcome(MILA, card);
    expect(isOnlySignUpWelcomeNotes(state.notes)).toBe(true);
    expect(isOnlySignUpWelcomeNotes(`Likes tea.\n\n${state.notes}`)).toBe(false);
    expect(isOnlySignUpWelcomeNotes(`## About\n\nLikes tea.\n\n${state.notes}`)).toBe(false);
    expect(isOnlySignUpWelcomeNotes("")).toBe(false);
  });
});

describe("syncSignUpWelcome", () => {
  let dir: string;
  let markerPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sign-up-welcome-"));
    markerPath = path.join(dir, "platform", "sign-up-welcome.json");
    resetSignUpWelcomeForTests();
  });

  afterEach(() => {
    resetSignUpWelcomeForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("waits while nothing was answered, applies once and then is done for good", async () => {
    const { card, state } = fakeCard();
    let answer: SignUpWelcomeResponse | null = null;
    const client = fakeClient(async () => answer);

    expect(await syncSignUpWelcome({ client, card, markerPath })).toBe("waiting");
    expect(fs.existsSync(markerPath)).toBe(false);

    answer = MILA;
    expect(await syncSignUpWelcome({ client, card, markerPath })).toBe("applied");
    expect(state.name).toBe("Mila");
    expect(JSON.parse(fs.readFileSync(markerPath, "utf8"))).toMatchObject({ answeredAt: MILA.answeredAt });

    state.name = "Someone else";
    expect(await syncSignUpWelcome({ client, card, markerPath })).toBe("done");
    expect(state.name).toBe("Someone else");
  });

  it("stops quietly against a platform from before the welcome", async () => {
    const client = fakeClient(async () => {
      throw new PlayerOneAdminApiError({
        operation: "get sign-up welcome",
        status: 404,
        body: "",
        method: "GET",
        path: "/api/sidecar/sign-up-welcome",
      });
    });
    expect(await syncSignUpWelcome({ client, card: fakeCard().card, markerPath })).toBe("unsupported");
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  it("does nothing on a self-hosted install", async () => {
    expect(await syncSignUpWelcome({ env: {}, card: fakeCard().card, markerPath })).toBe("unconfigured");
  });

  it("shares one request between the poller and the kick-off", async () => {
    let calls = 0;
    const client = fakeClient(async () => {
      calls += 1;
      return null;
    });
    const deps = { client, card: fakeCard().card, markerPath };
    await Promise.all([syncSignUpWelcome(deps), syncSignUpWelcome(deps)]);
    expect(calls).toBe(1);
  });
});

describe("the onboarding kick-off", () => {
  it("tells the first chat the name the operator gave at sign-up", () => {
    const text = buildOnboardingKickoffText({ cardName: "Mila" });
    expect(text).toContain("Operator card already has: name=Mila.");
    expect(text).toContain("skip asking for it");
  });

  it("says nothing about a name the card does not have", () => {
    expect(buildOnboardingKickoffText({})).not.toContain("name=");
  });
});
