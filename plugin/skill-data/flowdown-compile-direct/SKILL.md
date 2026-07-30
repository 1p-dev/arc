---
name: flowdown-compile-direct
description: Compatibility alias for the direct-write Flowdown Node compiler. The authoritative lifecycle now lives in `flowdown-compiler-node`; load that skill and continue in the same worker. Do not create a separate claw-code or hand-off workflow.
color: indigo
emoji: "✍️"
disable-model-invocation: true
---

# Flowdown direct compile compatibility

Load `flowdown-compiler-node` and follow it. That skill now owns the single direct-write lifecycle: compact context, reference selection, implementation, tests, deterministic preflight, `flow_build` and evidence.

Do not run the retired whole-filesystem catalogue search and do not start a separate coder merely to hand the artifact back for registration.
