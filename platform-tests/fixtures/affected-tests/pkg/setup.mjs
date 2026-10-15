// Runs before every test and is imported by none of them: a change to what it
// imports reaches every test, and no test's own graph shows it.
import { installed } from "./src/setup-helper.mjs";

globalThis.__affectedFixtureSetup = installed();
