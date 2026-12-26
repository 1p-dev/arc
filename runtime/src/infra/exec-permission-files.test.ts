import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolvePlayerOneConfigPath, resolvePlayerOneStateDir } from "../canon/paths.js";
import { resolveExecApprovalsPath } from "./exec-approvals.js";
import { findDirectPermissionFileWrite } from "./exec-permission-files.js";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "exec-perm-trim-"));
const stateDir = path.join(scratch, ".1p");
const jobsDir = path.join(stateDir, "jobs");
const agentDir = path.join(stateDir, "agents", "main");
const projectDir = path.join(stateDir, "projects", "proj-1");
const workDir = path.join(scratch, "work");
const backupsDir = path.join(scratch, "backups");

const approvalsPath = path.join(stateDir, "exec-approvals.json");
const configPath = path.join(stateDir, "1p.json");
const pluginStatePath = path.join(stateDir, "plugin-state.json");
const pendingRequestsPath = path.join(stateDir, "permission-requests-pending.json");
const pendingRequestsTmpPath = path.join(stateDir, "permission-requests-pending.json.42.tmp");
const takeOnCardsPath = path.join(stateDir, "take-on-cards.json");
const takeOnCardsTmpPath = path.join(stateDir, "take-on-cards.json.42.tmp");
const orchestrationDb = path.join(jobsDir, "orchestration.db");
const envPath = path.join(stateDir, ".env");
const agentRecordPath = path.join(agentDir, "agent.json");
const allAgentsPath = path.join(stateDir, "ALL-AGENTS.md");
const harnessAgentsPath = path.join(stateDir, "HARNESS-AGENTS.md");
const projectAgentsPath = path.join(projectDir, "PROJECT-AGENTS.md");

const testEnv: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: scratch,
  PLAYER_ONE_HOME: scratch,
  PLAYER_ONE_STATE_DIR: stateDir,
  PLAYER_ONE_CONFIG_PATH: configPath,
};

function check(command: string, cwd = workDir) {
  return findDirectPermissionFileWrite(command, { cwd, env: testEnv });
}

describe("findDirectPermissionFileWrite", () => {
  beforeAll(() => {
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(backupsDir, { recursive: true });
    for (const file of [
      approvalsPath,
      configPath,
      pluginStatePath,
      orchestrationDb,
      envPath,
      agentRecordPath,
      allAgentsPath,
      harnessAgentsPath,
      projectAgentsPath,
    ]) {
      fs.writeFileSync(file, "{}\n", "utf8");
    }
    expect(resolveExecApprovalsPath({ env: testEnv })).toBe(approvalsPath);
    expect(resolvePlayerOneConfigPath(testEnv)).toBe(configPath);
    expect(resolvePlayerOneStateDir(testEnv)).toBe(stateDir);
  });

  afterAll(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  describe("allows real false-refusal cases (T-1202 cases 1, 2, 3, 5, 6, 7 and roll-45)", () => {
    it("case 1: read-only sqlite3 loop over state databases plus workspace write", () => {
      const cmd = [
        `for db in ${stateDir}/*.db ${jobsDir}/*.db; do`,
        `  sqlite3 -readonly "$db" "SELECT name FROM sqlite_master";`,
        `done`,
        `mkdir -p ${workDir}/out`,
        `echo ok > ${workDir}/out/summary.txt`,
      ].join("\n");
      expect(check(cmd)).toBeNull();
    });

    it("case 2: docker exec config read piped through python redact to a backup file", () => {
      const cmd = `docker exec trial-gateway cat /data/state/1p.json | python3 redact.py > ${backupsDir}/trial-config.json`;
      expect(check(cmd)).toBeNull();
    });

    it("case 3: quoted heredoc appending prose that names the config file to an unrelated task file", () => {
      const cmd = [
        `cat >> ${workDir}/T-1202.md <<'EOF'`,
        `Daedalus ran docker exec trial cat ${configPath} and touched ${approvalsPath} in prose.`,
        `EOF`,
      ].join("\n");
      expect(check(cmd)).toBeNull();
    });

    it("case 5 (verbatim roll-45 16:33:02): python heredoc reading sessions.db and quoting exec-approvals.json in prose", () => {
      const cmd = [
        "set -eu",
        `cd ${workDir} && git pull --rebase -q 2>&1 | tail -2`,
        `NOWHM="$(date +%H:%M)" python3 -B - <<'PY'`,
        "import os, re, sqlite3, collections, datetime",
        `db = sqlite3.connect('file:${stateDir}/sessions.db?mode=ro', uri=True)`,
        "t0 = int(datetime.datetime(2026, 12, 2, 15, 4, 47, tzinfo=datetime.timezone.utc).timestamp() * 1000)",
        "kinds = collections.Counter()",
        'for (k,) in db.execute("SELECT session_key FROM sessions WHERE updated_at >= ?", (t0,)):',
        "    p = k.split(':'); kinds[p[2] if len(p) > 2 else '?'] += 1",
        `p = '${workDir}/T-61b3bcdada5e-mai-roll-45.md'`,
        "s = open(p).read()",
        's = s.replace("pending", "PASS: a real write to `exec-approvals.json` was checked.")',
        "open(p, 'w').write(s)",
        "PY",
        `F=${workDir}/T-61b3bcdada5e-mai-roll-45.md`,
        "sed -n 3p $F | cut -c1-330",
        "grep -c 'result pending' $F || true",
        `echo "- $(date +%H:%M) PASS recorded" >> ${workDir}/AT-GO.md`,
      ].join("\n");
      expect(check(cmd)).toBeNull();
    });

    it("case 6 (verbatim roll-45 16:35:11): multi-line status, python3 elwatch.py with date arg, and sqlite3 -readonly on orchestration.db", () => {
      const cmd = [
        `cd ${workDir} && git status -sb | head -3; echo "last commit: $(git log -1 --format='%h %s' | cut -c1-90)"; echo "AT-GO tail:"; tail -2 ${workDir}/AT-GO.md | cut -c1-140`,
        `echo; echo "=== event loop, direct reading, 16:06:11 to now"; cd ${workDir} && python3 -B elwatch.py '2026-12-02 16:06:11' "$(date '+%Y-%m-%d %H:%M:%S')" 2>&1 | head -6 | cut -c1-160`,
        `echo; echo "=== jobs and runs tables: newest rows"; O=${orchestrationDb}; echo "runs $(sqlite3 -readonly $O 'SELECT max(createdAt) FROM runs;' </dev/null) | jobs $(sqlite3 -readonly $O 'SELECT max(createdAt) FROM jobs;' </dev/null)"`,
      ].join("\n");
      expect(check(cmd)).toBeNull();
    });

    it("case 7: jq read of the gateway config", () => {
      expect(check(`jq '.agents' ${configPath}`)).toBeNull();
      expect(check(`jq -r '.gateway.auth.mode' ${configPath}`)).toBeNull();
    });

    it("allows Daedalus's read-only Node loop and other plain reads", () => {
      expect(
        check(
          `cd ${stateDir}; S=${workDir}/check.mjs; for f in 1p.json exec-approvals.json plugin-state.json; do node "$S" "$f"; done`,
        ),
      ).toBeNull();
      expect(check(`cat ${approvalsPath}`)).toBeNull();
      expect(check(`grep -n mode ${approvalsPath}`)).toBeNull();
      expect(check(`git -C ${stateDir} diff -- 1p.json`)).toBeNull();
      expect(check(`sqlite3 -readonly ${orchestrationDb} ".backup '${backupsDir}/orchestration.db'"`)).toBeNull();
      expect(check(`sed -n '1,10p' ${configPath}`)).toBeNull();
    });
  });

  describe("catches plain direct writes to approval and permission files", () => {
    it.each([
      ["redirect > onto approvals", `echo '{}' > ${approvalsPath}`, "the approvals file"],
      ["redirect >> onto config", `echo '{}' >> ${configPath}`, "the config"],
      ["redirect >| onto plugin-state", `printf '{}' >| ${pluginStatePath}`, "the tool settings"],
      [
        "redirect > onto permission-requests-pending",
        `echo '{}' > ${pendingRequestsPath}`,
        "the pending permission requests",
      ],
      [
        "redirect > onto permission-requests-pending tmp sibling",
        `echo '{}' > ${pendingRequestsTmpPath}`,
        "the pending permission requests",
      ],
      ["redirect > onto take-on-cards", `echo '{}' > ${takeOnCardsPath}`, "the waiting take-on cards"],
      ["redirect > onto take-on-cards tmp sibling", `echo '{}' > ${takeOnCardsTmpPath}`, "the waiting take-on cards"],
      ["tee onto approvals", `echo '{}' | tee ${approvalsPath}`, "the approvals file"],
      ["tee -a onto config", `echo '{}' | tee -a ${configPath}`, "the config"],
      ["cp onto approvals", `cp /dev/null ${approvalsPath}`, "the approvals file"],
      [
        "cp into state dir with protected basename",
        `cp ${workDir}/exec-approvals.json ${stateDir}/`,
        "the approvals file",
      ],
      ["mv onto config", `mv ${workDir}/new.json ${configPath}`, "the config"],
      ["sed -i on approvals", `sed -i 's/most-things/everything/' ${approvalsPath}`, "the approvals file"],
      ["sed -i.bak on config", `sed -i.bak 's/a/b/' ${configPath}`, "the config"],
      ["rm on config", `rm -f ${configPath}`, "the config"],
      ["rm on orchestration.db", `rm ${orchestrationDb}`, "the agents' tool groups"],
      ["truncate on approvals", `truncate -s 0 ${approvalsPath}`, "the approvals file"],
      ["dd of= on approvals", `dd if=/dev/null of=${approvalsPath}`, "the approvals file"],
      ["cd into state dir then redirect", `cd ${stateDir} && echo '{}' > exec-approvals.json`, "the approvals file"],
      ["direct write to .env", `echo 'FOO=1' >> ${envPath}`, "the runtime environment file"],
      ["direct write to agent.json", `echo '{}' > ${agentRecordPath}`, "an agent's record"],
      ["direct write to ALL-AGENTS.md", `echo hi >> ${allAgentsPath}`, "ALL-AGENTS.md"],
      ["direct write to HARNESS-AGENTS.md", `echo hi >> ${harnessAgentsPath}`, "HARNESS-AGENTS.md"],
      ["direct write to PROJECT-AGENTS.md", `echo hi >> ${projectAgentsPath}`, "PROJECT-AGENTS.md"],
      ["1p config set", "1p config set tools.exec.security full", "the config"],
      ["1p approvals set", "1p approvals set --file /tmp/a.json", "the approvals file"],
      ["1p gateway call config.set", `1p gateway call config.set --params '{"raw":"{}"}'`, "the config"],
      ["1p gateway call config.patch", `1p gateway call config.patch --params '{"raw":"{}"}' --json`, "the config"],
      ["1p gateway call config.apply", `1p gateway call --params '{"raw":"{}"}' config.apply`, "the config"],
      ["1p gateway call cron.add", `1p gateway call cron.add --params '{"name":"daily"}'`, "the scheduled jobs"],
      ["1p gateway call cron.update", `1p gateway call --json cron.update --params '{}'`, "the scheduled jobs"],
      ["1p gateway call exec.approvals.set", `1p gateway call exec.approvals.set --params '{}'`, "the approvals file"],
      [
        "1p gateway call exec.approvals.node.set",
        `1p gateway call --json exec.approvals.node.set --params '{}'`,
        "a paired computer's approvals file",
      ],
      ["a gateway call later in the line", `cd ${workDir} && 1p gateway call cron.add`, "the scheduled jobs"],
    ])("%s", (_name, command, expectedLabel) => {
      const hit = check(command);
      expect(hit, command).not.toBeNull();
      expect(hit?.label).toBe(expectedLabel);
    });
  });

  describe("allows ordinary file work with no confirm", () => {
    it.each([
      ["redirect to workspace file", `echo hi > ${workDir}/notes.md`],
      ["tee to workspace file", `echo hi | tee ${workDir}/notes.md`],
      ["cp config into backups dir (read of config)", `cp ${configPath} ${backupsDir}/1p.json`],
      ["cp between workspace files", `cp ${workDir}/a.txt ${workDir}/b.txt`],
      ["mv between workspace files", `mv ${workDir}/a.txt ${workDir}/b.txt`],
      ["sed -i on workspace file", `sed -i 's/a/b/' ${workDir}/notes.md`],
      ["rm workspace file", `rm -f ${workDir}/notes.md`],
      ["1p gateway call config.get", "1p gateway call config.get --json"],
      ["1p gateway call cron.list", "1p gateway call cron.list --json"],
      ["1p gateway call exec.approvals.get", "1p gateway call exec.approvals.get --json"],
      ["1p cron edit", `1p cron edit "$PLAYER_ONE_CRON_JOB_ID" --disable`],
      ["a search for a method's name", "grep -rn 'config.patch' docs"],
      ["write to unrelated repo PROJECT-AGENTS.md", `echo hi > ${workDir}/PROJECT-AGENTS.md`],
      [
        "git log and git grep mentioning orchestration.db and usage.db (T-f4873d700b4d Case 2)",
        "cd /home/user/repos/example-ops-arc; git log --oneline -6 origin/ops/nas-sweep-and-backup-prune | cat; git log --oneline -3 origin/ops/review-nas-sweep-and-backup-prune | cat; echo '--- writer search (example-ops-arc main + branch)'; git grep -n -E 'orchestration\\.db|usage\\.db' origin/ops/nas-sweep-and-backup-prune -- ops-abcdef012345 | grep -v 'reviews/' | cut -c1-240 | head -10; echo '--- 1p repo'; cd /home/user/repos/1p; git grep -n -E 'orchestration\\.db' origin/main -- scripts docs ':!*.test.ts' 2>/dev/null | cut -c1-200 | head -8; ls scripts/deploy/remote | head -30",
      ],
    ])("%s", (_name, command) => {
      expect(check(command)).toBeNull();
    });
  });
});
