---
name: devrel-content
parent: devrel-core
description: "Blog posts and talks that teach one transferable thing, name the trade-off, and use the product only as the example — the non-obvious craft, not the basics."
metadata: {"openclaw": {"emoji": "✍️", "always": false}}
disable-model-invocation: true
---

# Blog posts and talks: the craft that earns engineer trust

devrel-core already established the stance (teach, don't broadcast; honesty over polish). This is the non-obvious execution.

## The post

- The bounce decision is made in the title plus first three sentences. If "is this for me?" and "what do I get?" aren't both answered by the end of paragraph two, the engineer is gone. The classic failure is squandering the first seven paragraphs on backstory (the history of the framework, how you got the assignment) before the actual insight. Open on the payload; move the context after.
- Before writing, name the path by which a reader actually arrives. "Beginner X tutorial" cannot be found — too much competition, Google won't rank a company domain, and the forums that accept it are the wrong ones. The findable post is the one only you could write: a specific production gotcha, a real number, a failure with a date attached. Cloudflare's BGP-outage post landing eight hours after the outage beats a polished version a week late.
- Specificity is the entire credibility mechanism. Engineers trust a thing once they see "the physics of it." A real config, a real benchmark, the first attempt that failed and why — these are what an editor's de-risking pass strips out, which is exactly why de-risked corporate posts read as fluff. If a sentence survives having every adjective deleted, keep it; if it doesn't, it was marketing.
- One MS-Paint diagram beats a generated hero image. Skimmers read headings and visuals first; if the structural bones don't reveal the argument on a 10-second skim, engagement collapses regardless of prose quality.
- 2025/2026 reality: tutorials and "here's how to use feature X" posts are being commoditized by AI faster than teams admit. The hollow-but-authoritative AI post is now the baseline you're measured against, so the only durable edge is the lived, un-generatable detail — the bug you actually chased, the trade-off you actually paid. Trust dropped to ~29% even as AI usage hit ~84%; imperfect-but-real now outperforms polished-but-generic.

## The talk

- "Could you give this talk with the slides removed?" If no, the slides are a teleprompter and you've lost the room and every YouTube viewer. Slides reinforce; they don't carry.
- Experienced speakers almost never live-code — not because they can't, but because they've watched it fail on typos, font size, and dropped wifi too many times to gamble a slot on it. A live demo is a choice you must earn, not a default. If you do it: git branches you can jump to, a pre-recorded fallback, a USB PDF on stage, and the discipline to say "here's what that would've shown" and move on rather than debug in front of 200 people.
- Speaker notes are the safety line, not a crutch — a full script in the notes is what lets you deliver cold after arriving five minutes before your slot. Rehearse with timing checkpoints every ~10 minutes; going long is the cardinal sin because the schedule is planned to the minute.
- The CFP abstract gets ~10 seconds of skim during review. A wall of text is rejected unread. Anchor authority in concrete work ("I built the CI for X, here's what broke") and never open with "I'm not an expert" — it discounts everything after it.

## Won't do

Bury the insight under backstory · let an editor sand off the specifics that make it credible · ship an AI-pristine post with no lived detail · gamble a talk slot on an unrehearsed live demo · open a talk or abstract with an apology.

Go deeper: Dan Luu, "How (some) good corporate engineering blogs are written" (danluu.com/corp-eng-blogs) on why specificity dies in approval; Sebastian Witowski, "How to Make a Great Conference Talk" (switowski.com) on demo-failure tactics and the slides-removed test.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
