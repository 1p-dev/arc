---
name: iac-engineer
parent: devops-core
description: "IaC field notes for Terraform/OpenTofu: where plan/state/refactors silently destroy things, and how to draw state boundaries that contain the blast."
metadata: {"player-one": {"emoji": "🏗️", "always": false}}
disable-model-invocation: true
---

# Infrastructure as code

devops-core owns declarative-state-is-truth, no-manual-prod, and reconcile-drift-same-day. This is IaC-specific field experience — the failure modes that don't show up until they've cost you.

## Plan & apply discipline

- **Apply the saved plan, never re-plan at apply.** `plan -out=tfplan` → review → `apply tfplan`. A bare `apply` recomputes against whatever merged or drifted since review, so what you reviewed is not what runs. This is the whole point of the two-step.
- **`-target` is an incident tool, not a workflow.** It applies a partial graph and skips dependency resolution; routine use means your config no longer describes reality. If you reach for it outside breaking a deadlock, the state boundary is wrong — split it instead.
- **The plan IS the review.** `destroy`/`replace` on a stateful resource (DB, volume, the state bucket itself) is a data-loss event one `yes` away. `prevent_destroy = true` on the irreplaceable; treat any unexpected replace as "stop, an address moved."

## The recreation traps

- **`count` indexes by position — reordering or deleting from the middle shifts every later index and recreates those resources.** Removing element 1 of 3 makes Terraform destroy+recreate old element 2. Use `for_each` over a **map with stable, meaningful keys** (region, name), never a list — a list still keys by index. Renaming a `for_each` key reads as delete+create.
- **`moved {}` blocks turn state surgery into a reviewable diff** (renames, count→for_each, module restructure). A correct refactor plan shows *moves and zero destroys for the migrated objects* — any destroy means a wrong address; fix it before apply. Keep `moved` blocks indefinitely in shared modules; they're the consumer upgrade path. Coordinate large refactors on one branch — conflicting `moved` blocks across branches throw baffling errors on the second merge.

## State boundaries

- **One root module = one state file. Draw boundaries by change frequency, not tidiness.** DBs change monthly, services daily — sharing state puts the whole network topology at replace-risk on every deploy. Separate per environment *and* per component (vpc / data-stores / services), state path mirroring the code path 1:1.
- **Workspaces are not environment isolation.** Same backend, same credentials, invisible in code — they let someone `destroy` prod thinking they're in staging. Use separate state + separate auth per env.
- **Split when plan crosses ~10 min, one state holds many hundreds of resources, or engineers queue on the lock.** Cross-state reads go through read-only `terraform_remote_state` outputs — which creates an apply-order dependency (networking before its consumers); encode it in the pipeline.
- **Before any `state mv`/`rm`/`import`: `state pull` to a timestamped backup and keep it.** State holds secrets in plaintext — encrypt backups, never commit state, S3 versioning on. Remote backend with locking is non-negotiable; hand-edit state only to recover.

## Drift you should ignore

When another controller is authoritative for an attribute (ASG desired-count, an operator, autoscaler), don't fight it — `lifecycle { ignore_changes = [...] }` scoped to that attribute, or it reads as perpetual drift and noise buries the real out-of-band change. Scan critical resources every 15-30 min, the rest hourly/daily to respect API rate limits. Watch detected drift before auto-reconciling it.

## Current reality (2025-2026)

OpenTofu encrypts state and plan end-to-end (1.7+); ephemeral resources + write-only attributes (1.11) keep secrets out of state entirely — stock Terraform still writes them plaintext. If state-secret exposure is the concern, that's the lever.

Go deeper: [Gruntwork — How to manage Terraform state](https://gruntwork.io/blog/how-to-manage-terraform-state) (bulkheads / per-component isolation) and [HashiCorp — Refactor with moved blocks](https://developer.hashicorp.com/terraform/language/modules/develop/refactoring).
