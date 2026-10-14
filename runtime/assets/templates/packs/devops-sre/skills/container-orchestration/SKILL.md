---
name: container-orchestration
parent: devops-core
description: "Kubernetes resource/probe/disruption config that quietly causes OOMKills, throttling at low CPU, drains that hang forever, and autoscaler death spirals."
metadata: {"player-one": {"emoji": "☸️", "always": false}}
disable-model-invocation: true
---

# Container orchestration (Kubernetes)

devops-core owns reversible-in-stages and observability-as-done — don't repeat it. This is the orchestration-specific config that fails in non-obvious ways.

## Requests vs limits
- **Memory: request == limit.** Memory is non-compressible — crossing the limit is an OOMKill, not throttling. Size the request to P95 working set over a 7-day window + ~15%. `container_memory_working_set_bytes` (which includes page cache, socket/kernel buffers — not just your heap) is what the kernel kills on, so an app "using 50%" by RSS can still die.
- **CPU: set request, leave limit unset** for latency-sensitive services (Tim Hockin's standing advice; backed by a 2025 arXiv study showing a single limited pod took a **5× tail-latency hit with CPU to spare**, and that avoiding throttle needs **25-45% more provisioned CPU than observed usage**). The trap: CFS hands the limit out as a per-100ms quota; a multi-threaded pod burns the whole budget across cores in one slice, then sits throttled for the rest of the period — so you throttle at ~40% average CPU. Watch `container_cpu_cfs_throttled_periods_total`. Keep CPU limits only for batch/ML/untrusted tenants.
- On cgroup v2 (default on modern nodes), MemoryQoS maps request→`memory.min` and limit→`memory.high`, giving reclaim pressure before the hard OOM. cgroup v2 also kills the whole cgroup atomically, so the failure is actually visible to K8s instead of a silently reaped child.

## Probes
- **Liveness restarts; readiness gates traffic; startup shields slow boots.** A liveness probe that touches a DB or downstream auth turns a 20s dependency blip into a fleet-wide restart storm — load drops, more restarts, death spiral. Liveness must check *only* what a restart fixes (deadlock, stuck loop). Put dependency checks in readiness.
- Sizing: startup `failureThreshold × periodSeconds` > your P95 boot (e.g. 24×5s ≈ 120s); liveness `periodSeconds 10-30, failureThreshold 3`; readiness tighter (`5-10s`). Restart window ≈ `initialDelaySeconds + failureThreshold × periodSeconds` — compute it, don't eyeball it.

## Disruption & autoscaling
- **`minAvailable: 1` (or `maxUnavailable: 0`) on a single-replica Deployment = `disruptionsAllowed: 0` forever.** Drains hang, Cluster Autoscaler can't scale down, Karpenter can't consolidate — your "protected" service blocks every node rotation. Set `unhealthyPodEvictionPolicy: AlwaysAllow` so broken pods don't wedge the drain. PDB + `topologySpreadConstraints` is what actually prevents a voluntary disruption (the routine upgrade) from taking the service down.
- **HPA reacts to load it can already see** — it can't scale ahead of a spike. Scale on the leading work metric (RPS, queue depth, p99 latency via KEDA), not CPU, when the bottleneck is downstream. Asymmetric stabilization: scale up fast (`30-60s`), down slow (`300-600s`) to stop flapping. Stacking KEDA on HPA? The longer of KEDA `cooldownPeriod` and HPA stabilization wins.
- **Never run HPA and VPA on the same signal (CPU/mem)** — VPA raises requests → utilization % drops → HPA scales in → util climbs → VPA raises again: a feedback loop. Split them: VPA sizes requests, HPA scales replicas on RPS/queue. In-place pod resize is GA in 1.35, so VPA can right-size without restarts now.

Go deeper: the arXiv 2025 paper "CPU-Limits kill Performance" (arxiv.org/abs/2510.10747) and the Kubernetes docs on PodDisruptionBudget + unhealthyPodEvictionPolicy.
