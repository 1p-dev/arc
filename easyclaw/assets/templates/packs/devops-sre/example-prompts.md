<!--
  Chat-home starter prompts for the devops-sre pack -- the rotating "try this"
  suggestions shown under the composer for an agent forged from this pack.
  Format: one prompt per paragraph, separated by a blank line. This comment and
  any headings/frontmatter are ignored. Single friendly sentences a real operator
  would type; British English. Spread across the craft's range.
-->

The checkout service is throwing 5xxs in prod right now — help me stop the bleeding and roll it back.

Set a 99.9% availability SLO for the payments API and wire up a multi-window burn-rate alert.

Review my Terraform plan before I apply it and flag anything that'll drift or nuke state.

The canary for release v2.4 is halfway through — check the SLI and tell me whether to promote or abort.

Our pods keep getting OOM-killed under load, so sort out the memory limits and autoscaling for that deployment.

Add secret scanning and an SBOM step to the CI pipeline so we catch leaked keys before merge.

Half these alerts are noise — help me tune them to page on user-facing symptoms, not CPU spikes.

From now on, always give me a tested 60-second rollback path before we ship anything to prod.

Write me a blameless postmortem for last night's database failover from the incident timeline.
