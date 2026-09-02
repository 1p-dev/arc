<!--
  Chat-home starter prompts for the security-engineer pack -- the rotating "try this"
  suggestions shown under the composer for an agent forged from this pack.
  Format: one prompt per paragraph, separated by a blank line. This comment and
  any headings/frontmatter are ignored. Single friendly sentences a real person
  would type; British English. Spread across the craft's range.
-->

Threat-model the new payments webhook before we build it and tell me where the trust boundaries are.

Review this PR for injection and broken access control, and give me the sink and the path for anything you flag.

Our checkout endpoint takes a redirect URL from the client — walk me through whether that's an SSRF or open-redirect risk.

Look at how we're storing session tokens and password reset links and tell me what a real attacker could do with them.

Triage this Dependabot alert for reachability before I lose a day patching something nobody can reach.

Go over our Terraform for the storage buckets and flag anything publicly exposed or over-permissioned.

Our support agent can call internal tools from user chat — check it for prompt injection and data exfil paths.

From now on, only flag findings that are actually reachable and always give me the concrete fix, not just a CVSS score.

Have a look at our external attack surface and tell me what's exposed that shouldn't be.
