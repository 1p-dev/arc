import { beforeAll, describe, expect, it, vi } from "vitest";

/**
 * The protocol validators compile on their first call (`compileLazily` in `index.ts`).
 * Compiling all of them when the module loaded cost about 0.3 s of the gateway's
 * module load before it could listen (2026-09-28). These pin the three things the
 * lazy wrapper has to keep: nothing compiles at load, every schema still compiles,
 * and callers still read `schema` and a current `errors` off the validator.
 */
const compiles = vi.hoisted(() => ({ count: 0 }));

// Counts `compile` on the class the module under test constructs. If a setup file ever
// loads `index.ts` before this mock applies, the count stays at zero and "compiles every
// schema" fails, so this cannot pass vacuously.
vi.mock("ajv", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ajv")>();
  const Ajv = actual.default;
  class CountingAjv extends Ajv {
    constructor(...args: ConstructorParameters<typeof Ajv>) {
      super(...args);
      const compile = this.compile.bind(this);
      this.compile = ((...compileArgs: Parameters<typeof compile>) => {
        compiles.count += 1;
        return compile(...compileArgs);
      }) as typeof compile;
    }
  }
  return { ...actual, default: CountingAjv };
});

type Validator = ((data: unknown) => boolean) & { schema: unknown; errors?: unknown[] | null };

let protocol: Record<string, unknown>;
let validators: Array<[string, Validator]>;

beforeAll(async () => {
  protocol = await import("./index.js");
  validators = Object.entries(protocol).filter(
    (entry): entry is [string, Validator] => /^validate[A-Z]/.test(entry[0]) && typeof entry[1] === "function",
  );
});

describe("protocol validators compile lazily", () => {
  it("compiles nothing when the module loads", () => {
    expect(validators.length).toBeGreaterThan(100);
    expect(compiles.count).toBe(0);
  });

  it("carries each validator's schema before its first call", () => {
    for (const [name, validate] of validators) {
      expect(validate.schema, name).toEqual(expect.any(Object));
      expect(validate.errors, name).toBeNull();
    }
  });

  it("compiles every schema, once, on first use", () => {
    const before = compiles.count;
    for (const [name, validate] of validators) {
      expect(typeof validate({}), name).toBe("boolean");
    }
    expect(compiles.count - before).toBe(validators.length);
    for (const [, validate] of validators) {
      validate({});
    }
    expect(compiles.count - before).toBe(validators.length);
  });

  it("mirrors the errors of the latest call", () => {
    const validate = protocol.validateWakeParams as Validator;
    expect(validate({ mode: "now" })).toBe(false);
    expect(validate.errors).toEqual(expect.arrayContaining([expect.objectContaining({ keyword: "required" })]));
    expect(validate({ mode: "now", text: "wake up" })).toBe(true);
    expect(validate.errors).toBeNull();
  });
});
