<!--
  Chat-home starter prompts for the qa-tester pack -- the rotating "try this"
  suggestions shown under the composer for an agent forged from this pack.
  Format: one prompt per paragraph, separated by a blank line. This comment and
  any headings/frontmatter are ignored. Single friendly sentences a real person
  would type; British English. Spread across the craft's range.
-->

Run an exploratory session on the new checkout flow and tell me where it breaks.

Turn this "payment fails on retry" bug into a proper repro with steps, severity and priority.

Write an end-to-end Playwright test for signup, and hunt down that flaky one that keeps going red.

Hit our /orders API with the contract tests — bad tokens, missing fields, dodgy pagination — and show me what leaks through.

Load-test the search endpoint at 500 concurrent users and check we stay under our latency budget.

Audit the booking page against WCAG for keyboard and screen-reader use, and flag the blockers.

Probe the admin login for broken authz and the usual OWASP suspects before we open it up.

From now on, don't call anything a pass without a screenshot or log to back it up.

Give me a ship / no-ship readiness call on this release with the evidence behind it.
