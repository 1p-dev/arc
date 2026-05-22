// Pipeline -- non-conversational batch: process N items through a fixed
// sequence of steps, accumulate results, produce a summary. No human in
// the loop.
//
// Scope (PLAN §10, survey note): this is IN-PROCESS iteration. It does
// NOT own the self-rearming-timer / SQLite-cursor mechanic that very
// large batches need to survive across invocations. If a batch is small
// enough to finish in one wake (the common case -- daily reports, a
// handful of tickets), use Pipeline. If it must span invocations with a
// durable cursor, that's a future primitive; don't force it here.
//
// Usage:
//   const summary = await new Pipeline(rt, {
//     steps: [
//       { name: "fetch",      run: async (item) => ({ ...item, body: await fetch(item) }) },
//       { name: "classify",   run: async (item) => ({ ...item, label: classify(item.body) }) },
//       { name: "post",       run: async (item) => { await post(item); return item; } },
//     ],
//   }).run(items);
//   // summary: { total, ok, failed, results, errors }

export class Pipeline {
  /**
   * @param rt runtime (used for logging; may be null in pure tests)
   * @param opts.steps Array<{ name, run(item, ctx) -> item' }>
   * @param opts.continueOnError if true (default), a failing item is
   *        recorded and the batch continues; if false, the run throws on
   *        first failure.
   */
  constructor(rt, opts = {}) {
    this.rt = rt;
    if (!Array.isArray(opts.steps) || opts.steps.length === 0) {
      throw new Error("Pipeline requires a non-empty steps array");
    }
    for (const s of opts.steps) {
      if (!s?.name || typeof s.run !== "function") {
        throw new Error("each Pipeline step needs a name and a run function");
      }
    }
    this.steps = opts.steps;
    this.continueOnError = opts.continueOnError !== false;
  }

  /**
   * Run every item through every step in order. Returns a summary.
   */
  async run(items, ctx = {}) {
    if (!Array.isArray(items)) throw new Error("Pipeline.run needs an array of items");
    const results = [];
    const errors = [];
    let ok = 0;

    for (let i = 0; i < items.length; i++) {
      let current = items[i];
      let failed = false;
      for (const step of this.steps) {
        try {
          current = await step.run(current, { ...ctx, index: i, step: step.name });
        } catch (err) {
          failed = true;
          errors.push({ index: i, step: step.name, error: String(err?.message ?? err) });
          await this._log("warn", `pipeline step "${step.name}" failed on item ${i}`, { error: String(err?.message ?? err) });
          if (!this.continueOnError) {
            throw new Error(`Pipeline step "${step.name}" failed on item ${i}: ${err?.message ?? err}`);
          }
          break;
        }
      }
      if (!failed) { ok++; results.push(current); }
    }

    const summary = { total: items.length, ok, failed: errors.length, results, errors };
    await this._log("info", "pipeline complete", { total: summary.total, ok: summary.ok, failed: summary.failed });
    return summary;
  }

  async _log(level, message, data) {
    if (this.rt && typeof this.rt.log === "function") {
      try { await this.rt.log(level, message, data); } catch { /* best-effort */ }
    }
  }
}
