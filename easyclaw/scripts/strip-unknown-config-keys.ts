#!/usr/bin/env -S node --import tsx

/**
 * Strip config keys the schema no longer recognises.
 *
 * A version bump can rename or drop config keys. The old keys stay in openclaw.json and
 * fail validation, which blocks gateway startup. This removes exactly those keys and
 * nothing else.
 *
 * This used to run automatically inside `openclaw doctor --fix` during updates. Doctor is
 * disabled -- its other repairs assume a self-hosted single-tenant layout and damaged
 * managed instances -- so this one narrow behaviour lives here instead, as an explicit
 * step an operator chooses to run.
 *
 * Reports by default; only writes when asked.
 *
 *   node --import tsx scripts/strip-unknown-config-keys.ts            # report only
 *   node --import tsx scripts/strip-unknown-config-keys.ts --write    # apply
 *   node --import tsx scripts/strip-unknown-config-keys.ts --json     # machine-readable
 *
 * Exit codes: 0 nothing to remove, or removed successfully. 1 unknown keys found while
 * reporting (so CI can gate on it). 2 the config could not be read or written.
 */

import { stripUnknownConfigKeys } from "../src/commands/doctor-config-analysis.js";
import { readConfigFileSnapshot, writeConfigFile } from "../src/config/io.js";

type Result = {
  configPath: string;
  removed: string[];
  written: boolean;
};

function parseArgs(argv: string[]): { write: boolean; json: boolean } {
  return { write: argv.includes("--write"), json: argv.includes("--json") };
}

async function main(): Promise<number> {
  const { write, json } = parseArgs(process.argv.slice(2));

  const snapshot = await readConfigFileSnapshot();
  if (!snapshot.exists) {
    if (json) {
      console.log(JSON.stringify({ error: "config-missing", configPath: snapshot.path }));
    } else {
      console.error(`No config file at ${snapshot.path}.`);
    }
    return 2;
  }

  // `resolved` is post-$include/${ENV} but pre-runtime-defaults, which is what we must
  // write back: using the runtime-defaulted config would bake defaults into the file.
  const { config, removed } = stripUnknownConfigKeys(snapshot.resolved);

  const result: Result = { configPath: snapshot.path, removed, written: false };

  if (removed.length === 0) {
    if (json) {
      console.log(JSON.stringify(result));
    } else {
      console.log(`No unrecognised config keys in ${snapshot.path}.`);
    }
    return 0;
  }

  if (!write) {
    result.written = false;
    if (json) {
      console.log(JSON.stringify(result));
    } else {
      console.log(`Unrecognised config keys in ${snapshot.path}:`);
      for (const key of removed) {
        console.log(`  - ${key}`);
      }
      console.log("\nRe-run with --write to remove them.");
    }
    return 1;
  }

  try {
    await writeConfigFile(config, { expectedConfigPath: snapshot.path });
  } catch (err) {
    if (json) {
      console.log(JSON.stringify({ ...result, error: String(err) }));
    } else {
      console.error(`Failed writing ${snapshot.path}: ${String(err)}`);
    }
    return 2;
  }

  result.written = true;
  if (json) {
    console.log(JSON.stringify(result));
  } else {
    console.log(`Removed ${removed.length} unrecognised key(s) from ${snapshot.path}:`);
    for (const key of removed) {
      console.log(`  - ${key}`);
    }
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(String(err));
    process.exit(2);
  });
