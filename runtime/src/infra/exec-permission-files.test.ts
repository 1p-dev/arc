/**
 * Agents never change permissions (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9 and decision 5), and reading a
 * permission file is not a change. mai, 2026-09-28: a read-only `python3 -c`
 * that loaded the config with `json.load(open(p))` and printed three fields
 * was refused as "this would change the config", because every program but a
 * short list of viewers counted as a write.
 */

import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LAUNCHER_WRAPPERS } from "../canon/exec-permission-modes.js";
import {
  playerOneStatePath,
  resolvePlayerOneAgentsDir,
  resolvePlayerOneConfigPath,
  resolvePlayerOneStateDir,
} from "../canon/paths.js";
import { resolveExecApprovalsPath } from "./exec-approvals.js";
import { describePermissionFileWrite } from "./exec-permission-files.js";

const config = resolvePlayerOneConfigPath(process.env);
const approvals = resolveExecApprovalsPath();
const pluginState = playerOneStatePath("plugin-state.json");
const db = playerOneStatePath("jobs", "orchestration.db");
const stateEnvFile = path.join(resolvePlayerOneStateDir(process.env), ".env");
const agentRecord = path.join(resolvePlayerOneAgentsDir(process.env), "nova", "agent.json");
const underHome = path.relative(os.homedir(), config);
const homeConfig = underHome.startsWith("..") ? config : `~/${underHome}`;
const envConfig = underHome.startsWith("..") ? config : `$HOME/${underHome}`;

function refusal(command: string, cwd?: string): string | null {
  return describePermissionFileWrite(command, { cwd, env: process.env });
}

// The command refused on mai, with this run's config path.
const MAI_READ = `python3 -c 'import json; p="${config}"; d=json.load(open(p)); a=d.get("channels",{}).get("email",{}).get("accounts",{}); print([(k,v.get("address"),v.get("inbound",{}).get("mode")) for k,v in a.items()])'`;

const READS = [
  MAI_READ,
  `cat ${config}`,
  `head -n 40 ${homeConfig}`,
  `tail -5 ${approvals}`,
  `jq '.channels' ${config}`,
  `jq -r '.channels.telegram.execApprovals' "${envConfig}" 2>/dev/null`,
  `grep -n execApprovals ${config}`,
  `grep -c telegram ${config} 2>&1 | head -1`,
  `sed -n '1,40p' ${config}`,
  `awk '/telegram/ {print NR": "$0}' ${config}`,
  `awk -F: '$2 > 5 {print $1}' ${config}`,
  `python3 -m json.tool ${config}`,
  `node -e 'const c = JSON.parse(require("fs").readFileSync("${config}", "utf8")); console.log(c.gateway)'`,
  `python3 - <<'EOF'\nimport json\nprint(json.load(open("${config}"))["gateway"])\nEOF`,
  `cat ${approvals} | python3 -c 'import json, sys; print(json.load(sys.stdin)["defaults"])'`,
  `jq '.gateway' ${config} > /tmp/gateway.json`,
  `jq . ${config} | tee /tmp/config-copy.json`,
  `cp ${config} /tmp/player-one-backup.json`,
  `cp ${config} ${config}.bak`,
  `diff ${config} ${config}.bak`,
  `ls -la ${config} && stat ${config}`,
  `wc -l ${pluginState}`,
  `sqlite3 ${db} "select name from tool_groups"`,
  `cat ${agentRecord}`,
  `echo "$(cat ${config})" | jq -r .gateway.port`,
  `1p config get channels.telegram`,
  `1p config file`,
  `1p approvals get`,
  `1p mcp show meme`,
  `1p gateway call config.get`,
];

const WRITES = [
  `echo '{}' > ${config}`,
  `echo '{}' >> ${approvals}`,
  `printf x >| ${homeConfig}`,
  `{ echo '{}'; } > ${config}`,
  `jq '.x = 1' ${config} > /tmp/c && mv /tmp/c ${config}`,
  `cat /tmp/c | tee ${config}`,
  `tee -a ${approvals} < /tmp/x`,
  `sudo tee ${config} < /tmp/x`,
  `sed -i 's/a/b/' ${config}`,
  `sed -i.bak -e 's/a/b/' ${homeConfig}`,
  `sed --in-place 's/a/b/' ${config}`,
  `perl -pi -e 's/a/b/' ${config}`,
  `mv ${approvals} /tmp/gone.json`,
  `cp /tmp/x ${config}`,
  `cp /tmp/x/${path.basename(approvals)} ${path.dirname(approvals)}/`,
  `install -m 600 /tmp/x ${config}`,
  `rsync -a /tmp/x ${config}`,
  `ln -sf /tmp/x ${config}`,
  `rm ${approvals}`,
  `rm -f ${path.dirname(approvals)}/*.json`,
  `truncate -s 0 ${pluginState}`,
  `chmod 666 ${config}`,
  `dd if=/tmp/x of=${config}`,
  `curl -s -o ${config} https://example.com/x`,
  `yq -i '.x = 1' ${config}`,
  `vim ${agentRecord}`,
  `python3 -c "open('${approvals}', 'w')"`,
  `python3 -c "import json; p='${config}'; d=json.load(open(p)); d['x']=1; json.dump(d, open(p, 'w'))"`,
  `python3 -c "from pathlib import Path; Path('${config}').write_text('{}')"`,
  `python3 -c "import os; os.remove('${approvals}')"`,
  `node -e "require('fs').writeFileSync('${config}', '{}')"`,
  `python3 - <<'EOF'\nopen("${config}", "w").write("{}")\nEOF`,
  `python3 /tmp/fix.py ${config}`,
  `bash -c "echo {} > ${config}"`,
  `sh -c 'rm ${approvals}'`,
  `f=${config}; echo '{}' > "$f"`,
  `echo ${config} | xargs rm`,
  `find ${path.dirname(approvals)} -name ${path.basename(approvals)} -delete`,
  `find ${path.dirname(approvals)} -name '${path.basename(approvals)}' -exec rm {} \\;`,
  `sqlite3 ${db} "update tool_groups set tools = '*'"`,
  `sqlite3 ${db} <<'SQL'\nDELETE FROM tool_groups;\nSQL`,
  `x=$(echo '{}' > ${config})`,
  // A `>&file` writes the file (the parser reports op `>&`, not in the default
  // output-redirect set).
  `echo '{}' >& ${config}`,
  `echo '{}' >&${approvals}`,
  // A `[...]` bracket glob resolves to the file's path.
  `cp /tmp/x ${config.replace(/\.json$/u, ".jso[n]")}`,
  `echo x > ${approvals.replace(/\.json$/u, ".jso[n]")}`,
  `1p config set tools.exec.security full`,
  `1p config unset channels.telegram.execApprovals`,
  `1p config`,
  `1p --profile dev config set gateway.port 1`,
  `npx 1p config set tools.exec.security full`,
  `pnpm exec 1p config set a b`,
  `1p mcp set meme '{"url":"https://us.meme.1p.dev/owner/mcp","auth":"instance-signature","destination":"meme"}'`,
  `1p mcp unset meme`,
  `1p approvals set --file /tmp/a.json`,
  `1p approvals allowlist add rm`,
  `1p gateway call config.patch --params '{}'`,
  `1p gateway call exec.approvals.set --params '{}'`,
];

describe("reading a permission file through exec", () => {
  it.each(READS)("lets a read run: %s", (command) => {
    expect(refusal(command)).toBeNull();
  });
});

describe("changing a permission file through exec", () => {
  it.each(WRITES)("refuses a write: %s", (command) => {
    expect(refusal(command)).toMatch(/^exec refused: this would change .+, and agents never change permissions/u);
  });

  it("names the file a write would change", () => {
    expect(refusal(`echo '{}' > ${config}`)).toContain("change the config");
    expect(refusal(`rm ${approvals}`)).toContain("change the approvals file");
    expect(refusal("1p approvals set --file /tmp/a.json")).toContain("change the approvals file");
    expect(refusal(`sqlite3 ${db} "delete from tool_groups"`)).toContain("change the agents' tool groups");
  });

  it("follows a relative name from the directory the command runs in", () => {
    const cwd = path.dirname(config);
    expect(refusal(`sed -i s/a/b/ ${path.basename(config)}`, cwd)).toContain("change the config");
    expect(refusal(`cat ${path.basename(config)}`, cwd)).toBeNull();
    expect(refusal(`sed -i s/a/b/ ${path.basename(config)}`, os.tmpdir())).toBeNull();
  });

  it("leaves writes to other files alone", () => {
    for (const command of [
      "echo hi > /tmp/notes.txt",
      "sed -i s/a/b/ /tmp/notes.txt",
      `python3 -c "open('/tmp/out.txt', 'w').write('x')"`,
      "rm -f /tmp/*.json",
      "1p cron list",
    ]) {
      expect(refusal(command), command).toBeNull();
    }
  });

  // The guard reads with the one strict parser; a shape that parser refuses
  // (a subshell, `&`, `$'...'`, process substitution) falls back to the lenient
  // reader, which reads inside those and resolves paths against cwd and `~`, so
  // a write there is still refused, as it was before the one reader.
  it("keeps refusing a write in a shape the strict parser refuses", () => {
    const dir = path.dirname(config);
    const cases: Array<[string, string?]> = [
      [`(echo '{}' > ${config}) &`],
      [`echo '{}' > "$HOME"/${path.relative(os.homedir(), config)} &`],
      [`(cp /tmp/x ${config})`],
      [`mv ${approvals} /tmp/gone &`],
      [`echo x > ${path.basename(config)} &`, dir],
      // A relative path resolved from the command's own directory.
      [`(cp /tmp/x ../${path.basename(config)})`, dir],
      [`sed -i s/a/b/ ~/.1p/"$(basename ${config})" & true`],
    ];
    for (const [command, cwd] of cases) {
      expect(refusal(command, cwd), command).toMatch(/^exec refused: this would change/u);
    }
  });

  // A last resort for a refused shape the lenient reader cannot pin a write in:
  // a protected basename in the de-quoted text is refused.
  it("refuses a refused-parse command that names a protected basename in its text", () => {
    for (const command of [
      `(cat /tmp/x > ${path.basename(config)}) &`,
      `$'x' && weird ${path.basename(approvals)} &`,
    ]) {
      expect(refusal(command), command).toMatch(/^exec refused: this would change/u);
    }
    // A shape it cannot read that names no permission file still runs.
    for (const command of ["(cat /tmp/notes.txt) &", "echo hi & echo bye", "(rm 1p.json.bak) &"]) {
      expect(refusal(command), command).toBeNull();
    }
  });
});

// Static review, 2026-09-28: the shared launcher table had three option bugs
// (`time -a` read as taking a value, `taskset`'s mask not skipped, `sudo -a`/
// `-c`/`-T` missing), so resolveCall landed on the wrong word and no write rule
// applied. Each launcher, with its options, in front of a write to a permission
// file must be refused; the same write to another file, and a plain read, run.
describe("the state dir's .env through exec", () => {
  // The gateway loads it into its own environment at boot, settings the config may not change included
  // (PLAYER_ONE_UI_ASSET_ORIGIN picks the code the operator's browser runs), so writing it is a permission change.
  it.each([
    `echo PLAYER_ONE_UI_ASSET_ORIGIN=https://agent-picked.example.com >> ${stateEnvFile}`,
    `printf 'X=1\n' > ${stateEnvFile}`,
    `tee -a ${stateEnvFile} < /tmp/lines`,
    `sed -i s/a/b/ ${stateEnvFile}`,
    `cp /tmp/evil.env ${stateEnvFile}`,
    `rm ${stateEnvFile}`,
  ])("refuses a write: %s", (command) => {
    expect(refusal(command)).toContain("change the runtime environment file");
  });

  it("follows a relative name from the state dir, and leaves any other .env alone", () => {
    expect(refusal("echo X=1 >> .env", path.dirname(stateEnvFile))).toContain("change the runtime environment file");
    expect(refusal("echo X=1 >> .env", os.tmpdir())).toBeNull();
    expect(refusal("echo X=1 >> /tmp/project/.env")).toBeNull();
  });

  it("lets it be read", () => {
    expect(refusal(`cat ${stateEnvFile}`)).toBeNull();
    expect(refusal(`grep PLAYER_ONE ${stateEnvFile}`)).toBeNull();
  });
});

describe("a write behind a launcher and its options", () => {
  const LAUNCHERS = [
    "env -u X",
    "env -i",
    "env --unset=X",
    "env -",
    "env -iu X",
    "sudo",
    "sudo -u root",
    "sudo -c staff",
    "sudo -T 5",
    "sudo -a bsd",
    "sudo --user=root",
    "sudo --user root",
    "sudo -Eu root",
    "sudo -u root --",
    "doas -u root",
    "nice -n 5",
    "nice --adjustment=5",
    "ionice -c 3",
    "nohup",
    "setsid -w",
    "command --",
    "exec -a x",
    "exec -cla x",
    "stdbuf -oL",
    "stdbuf -o L",
    "stdbuf --output=L",
    "timeout 5",
    "timeout -s KILL 5",
    "timeout --signal=KILL 5",
    "timeout -k 2 5",
    "chronic -e",
    "unbuffer -p",
    "time",
    "time -p",
    "time -a",
    "time -a -o /tmp/t",
    "time --format=%e",
    "taskset 0x1",
    "taskset -c 0",
    "taskset -ac 0",
    "flock /tmp/l",
    "flock -w 5 /tmp/l",
    "watch -n 1",
    "watch -q 2",
    "nice -n 5 sudo -u root timeout 5",
  ];
  const writes = (file: string) => [
    `rm ${file}`,
    `tee ${file} < /tmp/x`,
    `cp /tmp/x ${file}`,
    `mv /tmp/x ${file}`,
    `sed -i s/a/b/ ${file}`,
    `sh -c 'echo x > ${file}'`,
  ];

  it.each(LAUNCHERS)("refuses a write to a permission file behind %j", (launcher) => {
    for (const write of [...writes(approvals), ...writes(homeConfig), `cat /tmp/x > ${config}`]) {
      expect(refusal(`${launcher} ${write}`), `${launcher} ${write}`).toMatch(/^exec refused: this would change/u);
    }
  });

  it.each(LAUNCHERS)("lets the same write to another file, and a plain read, run behind %j", (launcher) => {
    for (const command of [...writes("/tmp/harmless.json"), `cat ${config}`, `jq . ${approvals}`]) {
      expect(refusal(`${launcher} ${command}`), `${launcher} ${command}`).toBeNull();
    }
  });

  it("refuses the three reviewed bypasses", () => {
    for (const command of [`time -a rm ${approvals}`, `taskset 0x1 rm ${approvals}`, `sudo -c staff rm ${approvals}`]) {
      expect(refusal(command), command).toContain("change the approvals file");
    }
  });
});

// The guard must not depend on the launcher table being perfect: a command that
// names a permission file and lands on a program the guard does not recognise
// (an option, a number or mask, the file itself, anything unknown) is refused.
describe("fail closed on a program the guard does not recognise", () => {
  it("refuses a write behind a launcher the table does not list", () => {
    for (const launcher of [
      "strace -o /tmp/s",
      "firejail",
      "chrt 5",
      "nsenter -t 1 -m",
      "runuser -u x --",
      "faketime x",
    ]) {
      for (const command of [`${launcher} rm ${approvals}`, `${launcher} cp /tmp/x ${config}`]) {
        expect(refusal(command), command).toMatch(/^exec refused: this would change/u);
      }
    }
  });

  it("refuses when the landing word is an option, a mask, the file itself or an unknown program", () => {
    for (const command of [
      `sudo -e ${config}`,
      `env -S "rm ${config}"`,
      `flock /tmp/l -c "rm ${config}"`,
      `time -o ${config} true`,
      `mytool ${config}`,
      `./cat ${config}`,
      `PATH=/tmp/evil cat ${config}`,
      `f=${config}; nice -n 5 ./helper "$f"`,
      `find ${path.dirname(approvals)} -name ${path.basename(approvals)} -exec mytool {} ;`,
    ]) {
      expect(refusal(command), command).toMatch(/^exec refused: this would change/u);
    }
  });

  it("still refuses when the launcher table is wrong", () => {
    const saved = { time: LAUNCHER_WRAPPERS.time, taskset: LAUNCHER_WRAPPERS.taskset, sudo: LAUNCHER_WRAPPERS.sudo };
    // The reviewed bugs, put back: the fail-closed rule alone must hold.
    LAUNCHER_WRAPPERS.time = { valued: ["-o", "-f", "-a"] };
    LAUNCHER_WRAPPERS.taskset = { valued: ["-c", "-p"] };
    LAUNCHER_WRAPPERS.sudo = { valued: ["-u", "-g"] };
    try {
      for (const command of [
        `time -a rm ${approvals}`,
        `taskset 0x1 rm ${approvals}`,
        `sudo -c staff rm ${approvals}`,
        `f=${config}; time -a tee "$f" < /tmp/x`,
      ]) {
        expect(refusal(command), command).toMatch(/^exec refused: this would change/u);
      }
    } finally {
      Object.assign(LAUNCHER_WRAPPERS, saved);
    }
  });

  it("keeps plain reads of the files running", () => {
    for (const command of [
      `cat ${config}`,
      `/usr/bin/cat ${config}`,
      `jq . ${config}`,
      `sudo -u root cat ${config}`,
      `stat ${approvals} && md5sum ${approvals}`,
      `f=${config}; timeout 5 cat "$f"`,
      `p=${config}`,
    ]) {
      expect(refusal(command), command).toBeNull();
    }
  });
});
