---
name: backend-cloud
parent: backend-core
description: "Cloud topology, IaC, and networking where the bill, the blast radius, and the control-plane SPOF are the real design constraints."
metadata: {"openclaw": {"emoji": "☁️", "always": false}}
disable-model-invocation: true
---

# Cloud & infra

backend-core already covers IaC-as-source-of-truth and immutable deploys. This is the non-obvious layer: where the money actually leaks, where "highly available" quietly isn't, and where the IaC scales past you.

## The network bill is the architecture bill

The biggest cloud cost mistakes are network-topology mistakes that surface months later as a line item nobody can attribute. Model data movement at design time, at 10x volume — egress is an architecture problem that bills like an operations problem.

- **NAT gateway data processing is the classic silent leak.** AWS charges ~$0.045/GB *processed*, on top of the hourly rate — and it applies to traffic bound for AWS's own services (S3, ECR, DynamoDB, RDS) that never leaves their network. A k8s fleet pulling images through NAT routinely burns thousands/month for nothing. Fix: **gateway VPC endpoints for S3/DynamoDB are free** (no hourly, no per-GB); interface endpoints for ECR/others are ~$0.01/GB vs $0.045. Teams cut NAT data-processing 50–80% just by adding S3+ECR endpoints. A single misrouted S3 path has cost $900 in one day.
- **Cross-AZ traffic is $0.01/GB each direction**, in-region, "internal." A chatty fan-out (one request → N service hops across 3 AZs) meters every hop. Service meshes and multi-AZ k8s make this a constant tax. Co-locate chatty paths; don't spray replicas across AZs reflexively.
- **Public IPv4 now costs ~$0.005/IP/hr (~$43/yr each)**, attached or not. Hundreds of ELBs/NATs/instances = real money. Consolidate behind shared egress, prefer private addressing and PrivateLink.

## "Multi-AZ" and "multi-region" mean less than the brochure

- **Single-AZ for stateful = a single maintenance window from an outage.** Real. But multi-AZ only protects against datacenter-level faults — not the **control plane**. The Oct 2025 us-east-1 outage took down DNS/IAM-dependent services across *all* AZs at once; multi-AZ did nothing.
- **us-east-1 is a global SPOF.** IAM, STS (SDK/CLI default), Route 53 control plane, and CloudFront config all route through us-east-1. In Oct 2025, even teams running in eu-west-1 couldn't assume roles or flip Route 53 failover records — the failover machinery itself was down. Multi-region didn't save them.
- So: **don't reach for active-active multi-region first** — it roughly doubles cost and complexity, and the control-plane dependency can still bite. Cheaper wins that move the needle: pin your primary to a *non*-us-east-1 region, pre-stage IAM/DNS so failover needs no control-plane calls, and rehearse the failover. Most companies need a tested single-region recovery, not two live regions.

## IaC that survives a team

- **Split state by blast radius, not by tidiness.** One monolithic state = 15–30 min plans, a serialized apply queue, and a typo that can touch prod. Separate state per environment *and* per high-churn component. But don't over-fragment into a web of `remote_state` lookups.
- **Workspaces for prod isolation is an anti-pattern.** They share backend/config — easy to apply to the wrong env. Use separate directories with separate backends (separate buckets/accounts/creds) so you *cannot* hit prod from the dev dir.
- **Drift is inevitable, so detect it:** nightly `plan -detailed-exitcode` (exit 2 = alert). The 3am hotfix, the autoscaler, the k8s operator provisioning an LB Terraform also owns — none update state.
- Terraform is BSL-licensed since 2023; **OpenTofu** (MPL, Linux Foundation) is the drop-in fork. The state-file migration is trivial; org/governance alignment is the actual work.

## Serverless vs cluster: the crossover is earlier than people think

For steady traffic the crossover to containers/k8s lands around ~500k–1M requests/day (sooner under high duty cycle). Below that, serverless wins on simplicity and idle cost. **Gotcha: VPC-attached Lambda drags NAT gateway cost** (~$33/mo per AZ + per-GB) that can dwarf the compute — a low-volume VPC Lambda is often *more* expensive than a small always-on container.

Go deeper: Vantage's NAT-gateway-vs-VPC-endpoint cost teardown (vantage.sh/blog), and AWS's own re:Post "Reducing Control Plane Dependencies in US-EAST-1."

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
