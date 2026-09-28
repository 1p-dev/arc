/**
 * Agents never change permissions (planning/exec-approvals/
 * agent-permission-modes.md, section 9 and decision 5), and reading a
 * permission file is not a change. mai, 2026-09-28: a read-only `python3 -c`
 * that loaded the config with `json.load(open(p))` and printed three fields
 * was refused as "this would change the config", because every program but a
 * short list of viewers counted as a write.
 */

import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { easyStatePath, resolveEasyAgentsDir, resolveEasyConfigPath } from "../canon/paths.js";
import { resolveExecApprovalsPath } from "./exec-approvals.js";
import { describePermissionFileWrite } from "./exec-permission-files.js";

const config = resolveEasyConfigPath(process.env);
const approvals = resolveExecApprovalsPath();
const pluginState = easyStatePath("plugin-state.json");
const db = easyStatePath("jobs", "orchestration.db");
const agentRecord = path.join(resolveEasyAgentsDir(process.env), "nova", "agent.json");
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
  `cp ${config} /tmp/easy-backup.json`,
  `cp ${config} ${config}.bak`,
  `diff ${config} ${config}.bak`,
  `ls -la ${config} && stat ${config}`,
  `wc -l ${pluginState}`,
  `sqlite3 ${db} "select name from tool_groups"`,
  `cat ${agentRecord}`,
  `echo "$(cat ${config})" | jq -r .gateway.port`,
  `easy config get channels.telegram`,
  `openclaw config file`,
  `easy approvals get`,
  `easy gateway call config.get`,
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
  `easy config set tools.exec.security full`,
  `openclaw config unset channels.telegram.execApprovals`,
  `easy config`,
  `easy --profile dev config set gateway.port 1`,
  `npx openclaw config set tools.exec.security full`,
  `pnpm exec easy config set a b`,
  `easy approvals set --file /tmp/a.json`,
  `easy approvals allowlist add rm`,
  `easy gateway call config.patch --params '{}'`,
  `easy gateway call exec.approvals.set --params '{}'`,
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
    expect(refusal("easy approvals set --file /tmp/a.json")).toContain("change the approvals file");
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
      "easy cron list",
    ]) {
      expect(refusal(command), command).toBeNull();
    }
  });

  // The guard reads with the one strict parser. A shape that parser refuses is
  // a command it cannot fully read: it is a write when it names one of the
  // files (fail closed), and otherwise runs.
  it("treats a command it cannot fully read as a possible write when it names a file", () => {
    for (const command of [`(cat ${config}) &`, `cat ${config} & rm ${approvals}`, `echo hi; cat ${config}; ) evil`]) {
      expect(refusal(command), command).toMatch(/^exec refused: this would change/u);
    }
    // A shape it cannot read that names no permission file still runs.
    for (const command of ["(cat /tmp/notes.txt) &", "echo hi & echo bye"]) {
      expect(refusal(command), command).toBeNull();
    }
  });
});
