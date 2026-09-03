import { useEffect, useState } from "react";

/**
 * PARKED 2026-09-03 -- not mounted anywhere. See README.md in this directory.
 *
 * The split-flap tagline that sat under the new-chat hero ("How can {agent}
 * help today?"), cycling a shuffled pool of one-liners every ten seconds with
 * an airport-board flap-in. Lifted out of pages/Index.tsx verbatim; the only
 * change is the export.
 */

const PHRASES = [
  "All the LLMs you can swing a cat at",
  "The easiest way to take over the world",
  "Raw agent power, tamed and accessible",
  "More power than a Ducati but with less noise",
  "Your agents, actually doing what you asked",
  "Like herding cats, except the cats are helpful",
  "World domination, one polite request at a time",
  "Finally, middle management for robots",
  "Less clicking, more delegating",
  "Skynet, but polite",
  "Your to-do list's worst nightmare",
  "AI that actually turns up to work",
  "The robots are here and they brought ui",
  "Quietly replacing spreadsheets since 2026",
  "More agents than MI5",
  "Like Slack, but things actually get done",
  "Delegation at the speed of thought",
  "The inbox dictatorship you never knew you needed",
  "Your personal Jarvis, minus the billionaire",
  "Too many agents? No such thing",
  "Automate the boring bits, keep the glory",
  "Runs best when you're not looking",
  "A thousand monkeys, but they all have PhDs",
  "Ask nicely and watch it happen",
  "The back office nobody told you about",
  "Surprisingly good at following instructions",
  "Not quite sentient, but very keen",
  "Intelligence sold separately. Just kidding",
  "More intelligence per square pixel",
  "Putting the smart in smart casual",
  "Brains on tap, ego not included",
  "Clever enough to help, wise enough to ask first",
  "Won't tell you your idea is brilliant when it isn't",
  "AI that occasionally says no",
  "All signal, no sycophancy",
  "Helpful without the grovelling",
  "Board-room power in bedroom slippers",
  "All the capability, none of the PowerPoint",
  "Like a Fortune 500 but in pyjamas",
  "Corporate intelligence without the corporate",
  "The curiosity of a five-year-old with a research grant",
  "Childlike wonder, grown-up résumé",
  "Enthusiastic as a puppy, smart as a professor",
  "Asks why five times then solves it anyway",
  "Usually right, always confident",
  "Wrong sometimes, but fast about it",
  "Your excuse to leave early",
  "Does the work while you take the credit",
  "Finally, a reason to stop pretending to be busy",
  "HAL 9000 but with less of the crazy",
  "Less Terminator, more personal assistant",
  "Ships on Tuesday, not next quarter",
  "Think bigger, type less"
];

const FLAP = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#@*&!?/\\|";

function flapChar(ref: string) {
  if (!/[a-zA-Z0-9]/.test(ref)) return ref;
  return FLAP[Math.floor(Math.random() * FLAP.length)];
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function RotatingPhrase() {
  const [order] = useState(() => shuffle(PHRASES));
  const [index, setIndex] = useState(0);
  const [display, setDisplay] = useState<string[]>([]);
  const phrase = order[index];

  useEffect(() => {
    const target = phrase.split("");
    const len = target.length;
    const settled = new Array<boolean>(len).fill(false);
    const current = target.map((c) => (/[a-zA-Z0-9]/.test(c) ? flapChar(c) : c));
    setDisplay([...current]);

    let tick = 0;
    const interval = setInterval(() => {
      tick++;
      const settleUpTo = tick;
      let done = true;

      for (let i = 0; i < len; i++) {
        if (settled[i]) continue;
        if (!/[a-zA-Z0-9]/.test(target[i])) {
          settled[i] = true;
          current[i] = target[i];
          continue;
        }
        if (i <= settleUpTo) {
          settled[i] = true;
          current[i] = target[i];
        } else {
          done = false;
          current[i] = flapChar(target[i]);
        }
      }

      setDisplay([...current]);
      if (done) clearInterval(interval);
    }, 25);

    const revealMs = len * 25 + 200;
    const next = setTimeout(
      () => setIndex((prev) => (prev + 1) % order.length),
      revealMs + 10000,
    );

    return () => { clearInterval(interval); clearTimeout(next); };
  }, [index, phrase, order.length]);

  const words = phrase.split(" ");
  let offset = 0;

  return (
    <span className="inline-flex flex-wrap justify-center gap-x-[0.35em] font-mono tracking-wide" aria-label={phrase}>
      {words.map((word, wi) => {
        const start = offset;
        offset += word.length + 1;
        return (
          <span key={wi} className="inline-flex">
            {word.split("").map((targetChar, ci) => (
              <span key={ci} className="inline-block relative">
                <span className="invisible" aria-hidden="true">{targetChar}</span>
                <span className="absolute inset-0 flex items-center justify-center">
                  {display[start + ci] ?? "\u00A0"}
                </span>
              </span>
            ))}
          </span>
        );
      })}
    </span>
  );
}
