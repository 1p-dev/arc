---
created: 2026-06-20
updated: 2026-06-20
---
# Pure Strategy Registry Pattern

When each case has different behaviour, use one small interface, one pure strategy per case, and a registry that selects the strategy.

## Rule

Strategies should read an explicit context bag, including `now`, and return a decision. They should not perform I/O, read wall-clock time directly, or mutate shared state. Side effects belong in the caller after the strategy decision is made.

This keeps the behaviour unit-testable without mocks and makes per-case differences visible in one registry rather than scattered through conditionals.

## Examples

- Account cooldown strategies decide whether a provider/account should cool down.
- Channel contract registries choose per-channel behaviour while preserving a shared contract.

## History

- 2026-06-20: Created after the pattern recurred across cooldown and channel work.