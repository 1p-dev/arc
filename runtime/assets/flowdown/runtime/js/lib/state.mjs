// useState -- per-flow persisted state with two universal patterns baked
// in: history (append timestamped events) and ledger (read-before-write
// idempotency, "did I already do this?").
//
// State lives as JSON files under FLOWDOWN_APP_DATA_DIR, one file per key.
// Replaces the saveCampaignState / loadCampaign / campaignPath / appDir
// boilerplate every stateful artifact reinvented, plus the separate
// ledger[key] = result idempotency pattern.
//
// Usage:
//   const store = useState(rt, "campaigns");
//   let campaign = store.load(ref) ?? { ref, status: "draft" };
//   store.append(campaign, "details_confirmed", { title });
//   store.save(ref, campaign);
//
//   // idempotent send:
//   if (!store.ledger(ref, `invite:${contactId}`)) {
//     await conv.send(...);
//     store.ledger(ref, `invite:${contactId}`, { sentAt: Date.now() });
//   }

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

function appDataDir() {
  return process.env.FLOWDOWN_APP_DATA_DIR || join(process.cwd(), ".flowdown-state");
}

function safeKey(s) {
  return String(s ?? "default").replace(/[^A-Za-z0-9_-]/g, "_");
}

// Back the store with memory ONLY for scenario unit tests (single invocation —
// don't litter disk). The build acceptance smoke does a REAL trigger->resume across
// separate processes, so it must PERSIST to disk or the resume loses the state the
// trigger saved (submission_not_found). So: in-memory iff TEST_MODE and NOT the
// acceptance smoke.
const _testMode = () =>
  process.env.FLOWDOWN_TEST_MODE === "1" && process.env.FLOWDOWN_ACCEPTANCE_SMOKE !== "1";
const _mem = new Map();

export function useState(rt, namespace) {
  const ns = safeKey(namespace);

  const filePath = (key) => join(appDataDir(), `${ns}.${safeKey(key)}.json`);

  function load(key) {
    if (_testMode()) {
      return _mem.has(`${ns}.${key}`) ? structuredClone(_mem.get(`${ns}.${key}`)) : null;
    }
    const p = filePath(key);
    if (!existsSync(p)) return null;
    try {
      return JSON.parse(readFileSync(p, "utf8"));
    } catch {
      return null;
    }
  }

  function save(key, value) {
    if (_testMode()) {
      _mem.set(`${ns}.${key}`, structuredClone(value));
      return value;
    }
    mkdirSync(appDataDir(), { recursive: true });
    writeFileSync(filePath(key), JSON.stringify(value, null, 2), "utf8");
    return value;
  }

  /**
   * Append a timestamped event to an object's `history` array (mutates the
   * object AND persists it). Returns the object.
   */
  function append(obj, event, data = {}) {
    if (!obj || typeof obj !== "object") {
      throw new Error("useState.append needs an object to attach history to");
    }
    if (!Array.isArray(obj.history)) obj.history = [];
    obj.history.push({ at: new Date().toISOString(), event, data });
    const key = obj.ref ?? obj.id ?? obj.key;
    if (key != null) save(key, obj);
    return obj;
  }

  /**
   * Idempotency ledger for one entity. Stored per-namespace in a
   * dedicated file so it survives independent of the entity objects.
   *
   *   const led = store.ledger(entityKey);
   *   if (!led.has(action)) {        // not done yet
   *     await doSideEffect();
   *     led.mark(action, result);    // record it (result optional, defaults true)
   *   }
   *   led.get(action);               // the stored result, or undefined
   *
   * Read with has()/get() BEFORE a side effect; mark() AFTER.
   */
  function ledger(entityKey) {
    const ledKey = `__ledger.${safeKey(entityKey)}`;
    return {
      has(action) {
        const led = load(ledKey) ?? {};
        return Object.prototype.hasOwnProperty.call(led, action);
      },
      get(action) {
        const led = load(ledKey) ?? {};
        return led[action];
      },
      mark(action, value) {
        const led = load(ledKey) ?? {};
        led[action] = value === undefined ? true : value;
        save(ledKey, led);
        return led[action];
      },
    };
  }

  return { load, save, append, ledger, _filePath: filePath };
}

// Test helper -- clear the in-memory store between scenarios.
export function resetStateTestStore() {
  _mem.clear();
}
