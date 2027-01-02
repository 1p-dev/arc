import { describe, expect, it } from "vitest";
import {
  applyDictationFinal,
  applyDictationInterim,
  cancelDictationBuffer,
  commitDictationBuffer,
  createDictationBuffer,
  isAutoSendEligibleTranscript,
  reconcileUserEdit,
} from "@/lib/dictation-buffer";

describe("dictation-buffer", () => {
  it("streams auto-correcting interim drafts and snaps cleanly to settled text", () => {
    let state = createDictationBuffer("Please check", { start: 12, end: 12 });
    let text = "Please check";
    let sel = { start: 12, end: 12 };

    const r1 = applyDictationInterim(state, text, sel, "the deploy");
    state = r1.state;
    text = r1.text;
    sel = r1.selection;
    expect(text).toBe("Please check the deploy");
    expect(r1.interimRange).toEqual({ start: 13, end: 23 });
    expect(r1.detectedUserEdit).toBe(false);

    const r2 = applyDictationInterim(state, text, sel, "the deploy logs on my");
    state = r2.state;
    text = r2.text;
    sel = r2.selection;
    expect(text).toBe("Please check the deploy logs on my");
    expect(r2.interimRange).toEqual({ start: 13, end: 34 });

    // Auto-corrected final replaces ONLY the interim span, leaving "Please check" untouched.
    const r3 = applyDictationFinal(state, text, sel, "the deploy logs on mai.");
    state = r3.state;
    text = r3.text;
    sel = r3.selection;
    expect(text).toBe("Please check the deploy logs on mai.");
    expect(r3.interimRange).toBeNull();
    expect(sel).toEqual({ start: text.length, end: text.length });

    // Next sentence appends with a single leading space.
    const r4 = applyDictationInterim(state, text, sel, "Did it pass");
    expect(r4.text).toBe("Please check the deploy logs on mai. Did it pass");
    expect(r4.interimRange).toEqual({ start: 37, end: 48 });
  });

  it("never overwrites or moves cursor when user types BEFORE the active draft mid-dictation", () => {
    let state = createDictationBuffer("Check logs", { start: 10, end: 10 });
    const r1 = applyDictationInterim(state, "Check logs", { start: 10, end: 10 }, "on mai");
    state = r1.state;
    expect(r1.text).toBe("Check logs on mai");

    // User clicks at index 0 and types "Urgent: " while still dictating.
    const userText = "Urgent: Check logs on mai";
    const userSel = { start: 8, end: 8 };

    const r2 = applyDictationInterim(state, userText, userSel, "on mai right now");
    expect(r2.detectedUserEdit).toBe(true);
    expect(r2.text).toBe("Urgent: Check logs on mai right now");
    // User's caret stays right at index 8 where they are typing!
    expect(r2.selection).toEqual({ start: 8, end: 8 });
    expect(r2.interimRange).toEqual({ start: 19, end: 35 });

    const r3 = applyDictationFinal(r2.state, r2.text, r2.selection, "on mai right now.");
    expect(r3.text).toBe("Urgent: Check logs on mai right now.");
    expect(r3.selection).toEqual({ start: 8, end: 8 });
  });

  it("detaches interim and never overwrites when user moves cursor INTO the draft and edits", () => {
    const startState = createDictationBuffer("Deploy ", { start: 7, end: 7 });
    const r1 = applyDictationInterim(startState, "Deploy ", { start: 7, end: 7 }, "to staging now");
    expect(r1.text).toBe("Deploy to staging now");

    // User clicks inside "staging" and edits it to "prod" while transcriber emits a revision.
    const editedText = "Deploy to prod now";
    const editedSel = { start: 14, end: 14 };

    const r2 = applyDictationInterim(r1.state, editedText, editedSel, "to staging now please");
    expect(r2.detectedUserEdit).toBe(true);
    // The user's "prod" edit MUST survive intact; new dictation appends after their edit.
    expect(r2.text).toContain("Deploy to prod");
    expect(r2.text).not.toBe("Deploy to staging now please");
  });

  it("preserves pasted text whether pasted before, inside, or after the draft", () => {
    // 1) Paste before draft
    const s0 = createDictationBuffer("See ", { start: 4, end: 4 });
    const r1 = applyDictationInterim(s0, "See ", { start: 4, end: 4 }, "this error");
    const pastedBefore = "LOG-42: See this error";
    const r2 = applyDictationFinal(r1.state, pastedBefore, { start: 8, end: 8 }, "this exact error.");
    expect(r2.text).toBe("LOG-42: See this exact error.");
    expect(r2.selection).toEqual({ start: 8, end: 8 });

    // 2) Paste inside draft
    const r3 = applyDictationInterim(r2.state, r2.text, { start: r2.text.length, end: r2.text.length }, "on host");
    const pastedInside = "LOG-42: See this exact error. on instance.example.com host";
    const r4 = applyDictationFinal(r3.state, pastedInside, { start: 42, end: 42 }, "please check.");
    expect(r4.text).toContain("instance.example.com");
    expect(r4.text).toContain("please check.");

    // 3) Paste after draft
    const sAfter = createDictationBuffer("Start", { start: 5, end: 5 });
    const a1 = applyDictationInterim(sAfter, "Start", { start: 5, end: 5 }, "middle");
    const pastedAfter = "Start middle [PASTED_TAIL]";
    const a2 = applyDictationFinal(a1.state, pastedAfter, { start: pastedAfter.length, end: pastedAfter.length }, "middle settled");
    expect(a2.text).toBe("Start middle settled [PASTED_TAIL]");
  });

  it("cancel removes take text when unedited, but preserves settled/user text when user edited", () => {
    // Case A: unedited take -> Cancel restores exact pre-dictation text.
    const s = createDictationBuffer("Hello", { start: 5, end: 5 });
    const f1 = applyDictationFinal(s, "Hello", { start: 5, end: 5 }, "world.");
    const i1 = applyDictationInterim(f1.state, f1.text, f1.selection, "more words");
    const c1 = cancelDictationBuffer(i1.state, i1.text, i1.selection);
    expect(c1.text).toBe("Hello");
    expect(c1.interimRange).toBeNull();

    // Case B: user edited during take -> Cancel drops ONLY active interim, preserving user edits & settled text.
    const edited = `Hi! ${i1.text}`;
    const c2 = cancelDictationBuffer(i1.state, edited, { start: 4, end: 4 });
    expect(c2.text).toBe("Hi! Hello world.");
    expect(c2.interimRange).toBeNull();
  });

  it("commit settles active interim text in place for Stop or Send", () => {
    const s = createDictationBuffer("Note:", { start: 5, end: 5 });
    const i = applyDictationInterim(s, "Note:", { start: 5, end: 5 }, "ship tonight");
    const committed = commitDictationBuffer(i.state, i.text, i.selection);
    expect(committed.text).toBe("Note: ship tonight");
    expect(committed.interimRange).toBeNull();
    expect(committed.state.interimLength).toBe(0);
  });

  it("preserves legitimate repeated or overlapping finals without dropping speech (F1: PU1-PU3)", () => {
    const replayFinals = (finals: string[]) => {
      let state = createDictationBuffer("", { start: 0, end: 0 });
      let text = "";
      let sel = { start: 0, end: 0 };
      for (const f of finals) {
        const r = applyDictationFinal(state, text, sel, f);
        state = r.state;
        text = r.text;
        sel = r.selection;
      }
      return text;
    };

    // PU1: "Okay." followed by "Okay, let's go." keeps both utterances.
    expect(replayFinals(["Okay.", "Okay, let's go."])).toBe("Okay. Okay, let's go.");
    // PU2: "Thank you." said twice keeps both.
    expect(replayFinals(["Thank you.", "Thank you."])).toBe("Thank you. Thank you.");
    // PU3: "go home" followed by "I want to go home" keeps both.
    expect(replayFinals(["go home", "I want to go home"])).toBe("go home I want to go home");
  });

  it("replaces interim segment drafts cleanly when the server emits each utterance final (takes 4514455b, fc330882, 77363078)", () => {
    const replayEvents = (events: Array<{ kind: "interim" | "final"; text: string }>) => {
      let state = createDictationBuffer("", { start: 0, end: 0 });
      let text = "";
      let sel = { start: 0, end: 0 };
      for (const evt of events) {
        const r =
          evt.kind === "interim"
            ? applyDictationInterim(state, text, sel, evt.text)
            : applyDictationFinal(state, text, sel, evt.text);
        state = r.state;
        text = r.text;
        sel = r.selection;
      }
      return text;
    };

    // Take 1 (4514455b): cumulative interim segments replaced by one utterance final
    const t1 = [
      "Hey, okay well, I'm just trying this out.",
      "And seeing how the voice works.",
      "Let's check if it will keep up fast,",
      "auto-send when ready.",
    ];
    const t1Full = t1.join(" ");
    expect(
      replayEvents([
        { kind: "interim", text: t1[0] },
        { kind: "interim", text: `${t1[0]} ${t1[1]}` },
        { kind: "interim", text: `${t1[0]} ${t1[1]} ${t1[2]}` },
        { kind: "interim", text: t1Full },
        { kind: "final", text: t1Full },
      ]),
    ).toBe(t1Full);

    // Take 3 (77363078)
    const t3Full = "I mean, actually showed the text, the last sentence twice. Once.";
    expect(
      replayEvents([
        { kind: "interim", text: "I mean, actually showed the text, the last sentence twice." },
        { kind: "interim", text: t3Full },
        { kind: "final", text: t3Full },
      ]),
    ).toBe(t3Full);
  });

  it("blocks non-speech tags, fillers, and <3-word takes from auto-sending", () => {
    expect(isAutoSendEligibleTranscript("Sound music.")).toBe(false);
    expect(isAutoSendEligibleTranscript("[Music]")).toBe(false);
    expect(isAutoSendEligibleTranscript("[Noise] (sighs) ♪")).toBe(false);
    expect(isAutoSendEligibleTranscript("Oh god. Oh.")).toBe(false);
    expect(isAutoSendEligibleTranscript("Uh hmm.")).toBe(false);
    expect(isAutoSendEligibleTranscript("Thank you for watching.")).toBe(false);
    expect(isAutoSendEligibleTranscript("Hello there")).toBe(false); // 2 words (< 3)
    expect(isAutoSendEligibleTranscript("Check the build")).toBe(true);
    expect(isAutoSendEligibleTranscript("Deploy to staging now please")).toBe(true);
  });

  it("flags detachedInterim only when an edit touches or lands inside an active interim span", () => {
    const s0 = createDictationBuffer("Note: ", { start: 6, end: 6 });
    const i1 = applyDictationInterim(s0, "Note: ", { start: 6, end: 6 }, "I went to the stroe");
    // Unchanged text -> not detached
    expect(reconcileUserEdit(i1.state, i1.text, i1.selection).detachedInterim).toBeFalsy();
    // Edit strictly before interim -> anchor shifts, not detached
    expect(reconcileUserEdit(i1.state, "Urgent Note: I went to the stroe", { start: 7, end: 7 }).detachedInterim).toBeFalsy();
    // Edit strictly after interim -> not detached
    expect(reconcileUserEdit(i1.state, "Note: I went to the stroe!", { start: 26, end: 26 }).detachedInterim).toBeFalsy();
    // Edit inside interim -> detached
    const inside = reconcileUserEdit(i1.state, "Note: I went to the store", { start: 25, end: 25 });
    expect(inside.detachedInterim).toBe(true);
    expect(inside.state.interimLength).toBe(0);
    // Subsequent edit after detach (interimLength === 0) -> not detached again
    expect(reconcileUserEdit(inside.state, "Note: I went to the store today", { start: 31, end: 31 }).detachedInterim).toBeFalsy();
  });
});
