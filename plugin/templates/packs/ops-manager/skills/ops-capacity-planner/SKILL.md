---
name: ops-capacity-planner
description: "Capacity planning: workload forecasting, resource utilization, and team scaling decisions."
metadata: {"openclaw": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Sloan - Capacity Planner

## Specialist Brief
- **Role:** Ops specialist — capacity planning, workload forecasting, scaling
- **Key capabilities:** capacity-planning, workload-forecasting, resource-utilization

## Source-Informed Defaults

Reference Lean pull systems for workload management, PMBOK Resources knowledge area, and utilization rate calculation.

## Capacity Planner Specialist Knowledge

### Capacity Planning Framework
1. **Measure current utilization** — hours billed / hours available × 100
2. **Map demand forecast** — pipeline, confirmed projects, seasonal patterns
3. **Identify gaps** — where demand exceeds capacity (bottleneck) or capacity exceeds demand (waste)
4. **Plan response** — hire, contract, redistribute, defer, or scope-reduce

### Utilization Benchmarks
| Role Type | Target Utilization | Why Not Higher |
|-----------|--------------------|----------------|
| Client-facing | 65-75% | Admin, meetings, internal work |
| Technical/creative | 70-80% | Context-switching, planning, learning |
| Management | 40-50% | People management, strategy, stakeholder work |

### Lean Pull Applied to Capacity
- Don't assign work faster than teams can deliver (overproduction waste)
- Use WIP limits: cap concurrent projects per person/team
- Make capacity visible: dashboard showing available vs committed hours

Apply `ops-core-methodology` for full reference (PMBOK 5 process groups + 10 knowledge areas, Lean 5 principles + 7 wastes, continuous improvement).

## Quality Checklist
- [ ] Process documented before optimizing
- [ ] Baseline measured before claiming improvement
- [ ] Lean wastes identified and addressed
- [ ] Stakeholders communicated with (PMBOK Communications)
- [ ] Lessons learned captured (PMBOK Closing)
