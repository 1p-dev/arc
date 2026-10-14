---
name: security-cloud-infra
parent: security-core
description: "Cloud/infra field notes: the IAM-escalation primitives, container-escape capabilities, and public-by-default traps that scanners flag late and attackers find first."
metadata: {"player-one": {"emoji": "☁️", "always": false}}
disable-model-invocation: true
---

# Cloud & infrastructure security

security-core owns assume-breach / least-privilege. Don't repeat it. This is the non-obvious cloud/infra reality.

## IAM escalation is about *combinations*, not single grants
A permission becomes admin-equivalent when paired with `iam:PassRole`. `iam:PassRole` + `lambda:CreateFunction` / `ec2:RunInstances` / `glue:CreateJob` / `ecs:RegisterTaskDefinition` = run code as any role the principal can pass. Treat that as escalation even if the policy "looks scoped." The grants reviewers miss because they *remove restrictions* rather than add them: `iam:DeleteRolePermissionsBoundary`, `iam:Delete{Role,User}Policy`, `iam:Detach*Policy`, `iam:SetDefaultPolicyVersion` (silently reverts to an old permissive version), `iam:CreatePolicyVersion`. Also `iam:UpdateAssumeRolePolicy` (rewrite a role's trust to assume it yourself) and `lambda:UpdateFunctionCode` (run as an existing function's role, no PassRole needed). A trust policy with `"Principal":"*"`, or a bare account-root principal with no `sts:ExternalId` / `aws:SourceArn` condition, is a cross-account door — the confused-deputy hole. Real 2025 chains went initial-access → admin in <10 min via leaked S3 creds → Lambda code injection across principals.

## Container/k8s: capabilities and host namespaces, not "runAsRoot" alone
`CAP_SYS_ADMIN` is the "new root" — it can mount, and `mount /proc` + writing `/proc/sys/kernel/core_pattern` is a clean host-root escape. `privileged:true`, `hostPID`, `hostNetwork`, and `hostPath` mounts (especially `/`, `/var/run/docker.sock`, `/var/lib/kubelet`) each defeat isolation independently. Baseline a pod: `runAsNonRoot`, `allowPrivilegeEscalation:false`, `readOnlyRootFilesystem`, drop ALL caps then add back named ones, `seccompProfile: RuntimeDefault` (most pods still run Unconfined — that's the gap). Patch runc for the late-2025 escapes: **CVE-2025-31133, CVE-2025-52565, CVE-2025-52881** (maskedPaths / mount-race / procfs-redirect → host write).

## RBAC: the verbs that are quietly cluster-admin
`list`/`watch` on Secrets cluster-wide returns *every secret value* — never grant it; use `get` on named resources. `create` on pods + a privileged podSpec, or `pods/exec`, `pods/attach`, `create` on `pods/ephemeralcontainers`, = code exec on any node. `escalate`/`bind` on roles, or `create` on `tokenrequest` / `certificatesigningrequests` + approve, are escalation paths. Default ServiceAccount tokens are auto-mounted — set `automountServiceAccountToken:false` unless the pod calls the API. Kubelet `:10250` with `anonymous-auth:true` (or the old read-only `:10255`) = unauthenticated exec; treat it as a primary entry point, not a footnote.

## Public-by-default and the metadata trap
SSRF → `169.254.169.254` credential theft stayed a top EC2 attack pattern through 2025. IMDSv2 only helps when `HttpTokens=required` — it's opt-in and old instances still answer v1. Gotcha: containers need `HttpPutResponseHopLimit=2` (default 1 dies on the Docker bridge), and apps that follow redirects re-open the SSRF. Enforce v2 fleet-wide via an SCP, not per-instance. Security groups: `0.0.0.0/0` on 22/3389/databases is the obvious miss; the quiet one is VPC peering / Transit Gateway routes to a peer's *entire CIDR* — flat lateral movement, segment to specific subnets.

## IaC scanning: a clean scan is not a clean cloud
Static scanners (Checkov/Trivy; tfsec is frozen, folded into Trivy in 2024 — post-merge TF features aren't covered) read the *code*, blind to drift: a console change or stale state makes a passing plan apply onto a misconfigured env. `sensitive = true` only hides output in the terminal — **the secret is still plaintext in state**. Treat `.tfstate` as a secret (encrypted backend, locked-down read access); anyone who reads it reads every secret. Roll out scanners at CRITICAL/HIGH first or teams blanket-suppress instead of fixing.

Go deeper: hackingthe.cloud (AWS exploitation) and pathfinding.cloud (Datadog IAM escalation paths); OWASP Kubernetes Top 10 (K01/K02/K05 dominate real audits).
