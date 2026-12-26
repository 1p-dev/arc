import { describe, expect, it } from "vitest";
import { describeExpandedVaultReferenceRefusal } from "./bash-tools.exec-vault-expanded-refs.js";

const ITEM = "3f1a2b8c-1111-4a2b-9c3d-5e6f7a8b9c0d";
const refusal = (command: string) => describeExpandedVaultReferenceRefusal({ command, cwd: "/tmp", env: {} });

describe("describeExpandedVaultReferenceRefusal", () => {
  it("refuses a loop that fills in the reference, naming the command and what to write instead", () => {
    expect(refusal(`for ref in a b; do player-one-vault file KC=vault:$ref -- bash -c 'wc -c "$KC"'; done`)).toBe(
      "exec denied: the Vault reference in `player-one-vault file KC=vault:$ref -- bash -c 'wc -c \"$KC\"'` " +
        "is filled in by the shell, and a reference is prepared only when the command writes it out in full. " +
        "Write one player-one-vault command for each item, each with its own vault:{item-id}, " +
        "and join them with && or ; or run each in its own exec.",
    );
  });

  it.each([
    ["braces around the name", "player-one-vault file A=vault:${ref} -- ./run.sh"],
    ["braces around both", "player-one-vault file A=vault:{${ref}} -- ./run.sh"],
    ["braces around both, for env", "player-one-vault env A=vault:{${ref}} -- ./run.sh"],
    ["a second binding", "player-one-vault env MODE=fast A=vault:{${ref}} ./run.sh"],
    ["double quotes", 'player-one-vault file "A=vault:$ref" -- ./run.sh'],
    ["a quoted name", 'player-one-vault file A=vault:"$ref" -- ./run.sh'],
    ["a command substitution", "player-one-vault file A=vault:$(cat id) -- ./run.sh"],
    ["a later part of the line", "cd /tmp && player-one-vault file A=vault:$ref -- ./run.sh"],
  ])("refuses a reference filled in through %s", (_name, command) => {
    expect(refusal(command)).toContain("is filled in by the shell");
  });

  it.each([
    ["a reference written out", `player-one-vault env A=vault:{${ITEM}} -- ./run.sh "$1"`],
    ["a host called vault beside a reference", `player-one-vault env A=vault:{${ITEM}} -- nc vault:$PORT`],
    ["a host called vault and its port", "player-one-vault env MODE=fast -- nc vault:$PORT"],
    ["a variable set to a host and its port", "player-one-vault env HOST=vault:$PORT -- ./run.sh"],
    ["an argument that looks like a binding", "player-one-vault env MODE=fast -- make HOST=vault:$PORT"],
    ["text that mentions vault:", 'player-one-vault env NOTE="see vault: $ref" -- ./run.sh'],
    ["a single-quoted binding", "player-one-vault file 'A=vault:$ref' -- ./run.sh"],
    ["a host called vault in an address", 'player-one-vault env -- curl "http://vault:$PORT/v1"'],
    ["single-quoted text", "player-one-vault env -- sh -c 'echo vault:$ref'"],
    ["an escaped dollar", "player-one-vault env -- echo vault:\\$ref"],
    ["another program", "echo vault:$ref"],
  ])("leaves %s alone", (_name, command) => {
    expect(refusal(command)).toBeNull();
  });
});
