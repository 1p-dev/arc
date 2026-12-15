/*
 * A sample arc shaped exactly as the gateway answers `arc.tree`, `arc.waiting`, `arc.needs` and `journal.query`, for
 * shots of the live arc app (`runtime/assets/apps/arc-live/`) without a gateway. A plain script for the page: it defines
 * `window.__arcLiveSample(now, { calm, many })` and `window.__arcLiveFakeSdk(sample)`, the SDK's shape over the sample.
 * `many` (a number) adds that many helpers to the UI division, a few of them running, so the Organization page folds
 * its chats past 24. Times are minutes before `now`, so the lanes are full whenever it runs. Names are neutral examples.
 */
(function () {
  "use strict";

  var MIN = 60000;
  var ROOT = "agent:main:main";

  function sample(now, opts) {
    var calm = !!(opts && opts.calm);
    var many = opts && opts.many > 0 ? Math.floor(opts.many) : 0;
    var at = function (minAgo) {
      return now - minAgo * MIN;
    };
    var iso = function (minAgo) {
      return new Date(at(minAgo)).toISOString();
    };
    var D = { company: "company-5e1d2c", platform: "platform-7a3b91c2", arc: "arc-2b7c91d4", runtime: "runtime-9c1e44", ui: "ui-0f868447db37", memory: "memory-31aa7b", orch: "orchestration-e5b210", fold: "fold-8d2f6a" };
    var s = function (key, parentKey, depth, title, label, role, division, state, lastMin, extra) {
      return Object.assign({ key: "agent:main:" + key, parentKey: parentKey ? "agent:main:" + parentKey : null, depth: depth, agentId: "main", label: label, title: title, state: state, halted: false, role: role, divisionId: division, divisionName: null, leads: [], statusLine: null, lastActiveAt: iso(lastMin), latestEntry: null }, extra || {});
    };
    var sessions = [
      s("main", null, 0, "Northwind launch", null, "manager", null, "running", 1, { statusLine: "Showing the operator the launch plan as it lands" }),
      s("company", "main", 1, "Company", "Company manager", "manager", D.company, "done", 50, { leads: [D.company] }),
      s("platform", "main", 1, "Platform", "Platform manager", "manager", D.platform, "running", 3, { leads: [D.platform], statusLine: "Checking the other containers' restart policy" }),
      s("daedalus", "platform", 2, null, "Daedalus", "worker", D.platform, "running", 2, { statusLine: "Build cache trimmed to 10 GB before the dev build" }),
      s("arc", "main", 1, "Arc", "Arc lead", "manager", D.arc, "running", 4, { leads: [D.arc], statusLine: "Sweeping old task files: 52 of 750 checked" }),
      s("runtime", "arc", 2, null, "Runtime manager", "manager", D.runtime, "running", 6, { leads: [D.runtime], statusLine: "Checking the tree call carries each latest line" }),
      s("ui", "arc", 2, null, "UI manager", "manager", D.ui, "done", 9, { leads: [D.ui] }),
      s("designer", "ui", 3, null, "Design worker", "worker", D.ui, "running", 2, { statusLine: "Mockup B started: the living map" }),
      s("memory", "arc", 2, null, "Memory manager", "manager", D.memory, "running", 7, { leads: [D.memory], statusLine: "Re-indexing the arc memory after today's moves" }),
      s("orch", "arc", 2, null, "Orchestration manager", "manager", D.orch, "done", 12, { leads: [D.orch] }),
      s("coder", "orch", 3, null, "Coder", "worker", D.orch, "running", 1, { statusLine: "Finding a worker for the first real test task" }),
      s("reviewer", "orch", 3, null, "Reviewer", "worker", D.orch, "done", 14),
      s("fold", "main", 1, "Fold", "Fold manager", "manager", D.fold, "done", 80, { leads: [D.fold] }),
    ];
    // A crowded division: every sixth helper running, the others last heard from further and further back.
    for (var n = 1; n <= many; n += 1) {
      var running = n % 6 === 1;
      sessions.push(s("helper-" + n, "ui", 3, null, "Design helper " + n, "worker", D.ui, running ? "running" : "done", 3 + n * 9, running ? { statusLine: "Drafting page " + n + " of the launch site" } : null));
    }
    var div = function (id, name, lead) {
      return { id: id, name: name, leadKey: "agent:main:" + lead, managerKeys: ["agent:main:" + lead], counts: { sessions: 1, managers: 1, workers: 0, running: 0 } };
    };
    var divisions = [div(D.company, "Company", "company"), div(D.platform, "Platform", "platform"), div(D.arc, "Arc", "arc"), div(D.runtime, "Runtime", "runtime"), div(D.ui, "UI", "ui"), div(D.memory, "Memory", "memory"), div(D.orch, "Orchestration", "orch"), div(D.fold, "Fold", "fold")];
    if (many) {
      // The UI division's counts as the gateway gives them, its helpers in.
      var ui = sessions.filter(function (x) {
        return x.divisionId === D.ui;
      });
      var uiRunning = ui.filter(function (x) {
        return x.state === "running";
      }).length;
      divisions.find(function (v) {
        return v.id === D.ui;
      }).counts = { sessions: ui.length, managers: 1, workers: ui.length - 1, running: uiRunning };
    }
    sessions.forEach(function (x) {
      var d = divisions.find(function (v) {
        return v.id === x.divisionId;
      });
      x.divisionName = d ? d.name : null;
    });
    var id = 100;
    var e = function (who, minAgo, status, note, extra) {
      var session = sessions.find(function (x) {
        return x.key === "agent:main:" + who;
      });
      id += 1;
      return Object.assign({ id: id, at: at(minAgo), who: session.label || session.title, sessionKey: session.key, managerKey: session.parentKey, rootKey: ROOT, kind: "event", scale: "task", urgency: "routine", status: status, taskId: null, files: [], note: note, role: session.role, divisions: session.divisionId ? [session.divisionId] : [], arc: ROOT, project: null, currentStatus: null, runtime: false }, extra || {});
    };
    var rt = { runtime: true };
    var entries = [
      e("platform", 38, "completed", "Docker daemon crashed at 00:21; 22 containers back by 00:23", { urgency: "major", taskId: "docker", headline: "Docker daemon recovery" }),
      e("platform", 44, "active", "Docker live-restore: reload with no restarts", { taskId: "docker", headline: "Docker live-restore setup" }),
      e("daedalus", 36, "active", "Started a task.", rt),
      e("daedalus", 30, "active", "Live-restore on; checking the containers came back", { taskId: "restore", headline: "Container restore check" }),
      e("daedalus", 22, "completed", "Docker live-restore is on; 46 containers up before and after", { taskId: "restore", headline: "Live-restore verified across containers" }),
      e("daedalus", 2, "active", "Build cache trimmed to 10 GB before the dev build", { taskId: "cache", headline: "Build cache trim" }),
      e("main", 26, "active", "Asked each division for its plan for the launch week", { taskId: "launch-plan", headline: "Launch week plans" }),
      e("main", 4, "completed", "Showing the operator the launch plan as it lands", { urgency: "notable", scale: "milestone", taskId: "launch-milestone", headline: "Launch plan ready for review" }),
      e("arc", 33, "active", "Sweep of about 750 old task files started", { taskId: "sweep", headline: "Old task file sweep" }),
      e("arc", 8, "active", "Sweeping old task files: 52 of 750 checked", { taskId: "sweep", headline: "52 of 750 task files checked" }),
      e("runtime", 19, "active", "Started a task.", rt),
      e("runtime", 6, "active", "Checking the tree call carries each latest line", { taskId: "tree", headline: "Tree latest-line check" }),
      e("ui", 16, "waiting", "Pick the first page to build for the launch site?", { taskId: "pick", urgency: "notable", headline: "First launch site page", waitsOn: { kind: "question", ref: "req-7a20e8" } }),
      e("designer", 21, "active", "Started a task.", rt),
      e("designer", 13, "completed", "Mockup A is open: the control room", { taskId: "mock-a", headline: "Control room mockup" }),
      e("designer", 2, "active", "Mockup B started: the living map", { taskId: "mock-b", headline: "Living map mockup" }),
      e("memory", 25, "active", "Re-indexing the arc memory after today's moves", { taskId: "index", headline: "Arc memory re-index" }),
      e("memory", 11, "active", "Filed 14 of today's decisions", { taskId: "index", headline: "Filed 14 decisions" }),
      e("orch", 29, "waiting", "Start the first real test task now, or wait for the safe-to-code checklist?", { taskId: "start-now", headline: "First test task budget", waitsOn: { kind: "question", ref: "req-3c91d4" } }),
      e("orch", 18, "blocked", "The coding harness hit its usage limit; it waits until 16:49", { taskId: "limit", urgency: "notable", headline: "Coding harness usage limit", waitsOn: { kind: "lock", ref: "ci-slot-lock" } }),
      e("coder", 27, "active", "Started a task.", rt),
      e("coder", 15, "failed", "One auth test fails only on Node 24; checking it is the runtime", { taskId: "node24", headline: "Node 24 auth test check" }),
      e("coder", 1, "active", "Finding a worker for the first real test task", { taskId: "worker", headline: "Worker assignment for test task" }),
      e("reviewer", 35, "active", "Started a task.", rt),
      e("reviewer", 24, "active", "Re-review: the harness journal step reads clean", { taskId: "review", headline: "Harness journal review" }),
      e("reviewer", 14, "completed", "Review passed; live journalling proof passed on the dev site", { taskId: "review", headline: "Live journalling proof passed" }),
      e("reviewer", 14, "completed", "Finished the task.", rt),
      e("company", 50, "completed", "Finished the task.", rt),
    ];
    if (calm) {
      entries = entries.map(function (x) {
        return x.status === "waiting" || x.status === "blocked" ? Object.assign({}, x, { status: "completed", note: "Settled: " + x.note }) : x;
      });
    }
    entries.sort(function (a, b) {
      return b.at - a.at || b.id - a.id;
    });
    var waitingItems = calm
      ? []
      : entries
          .filter(function (x) {
            return x.status === "waiting" || x.status === "blocked";
          })
          .map(function (x) {
            var session = sessions.find(function (y) {
              return y.key === x.sessionKey;
            });
            return { id: x.id, taskId: x.taskId, sessionKey: x.sessionKey, label: session.label, divisionId: session.divisionId, divisionName: session.divisionName, status: x.status, kind: x.kind, scale: x.scale, urgency: x.urgency, note: x.note, since: x.at };
          });
    // What agents asked the operator through the inbox: the journal's waits above are work status and are not these.
    var need = function (who, id, minAgo, question, extra) {
      var session = sessions.find(function (x) {
        return x.key === "agent:main:" + who;
      });
      return Object.assign({ id: id, sessionKey: session.key, label: session.label, divisionId: session.divisionId, divisionName: session.divisionName, question: question, context: null, options: [], urgency: "normal", since: at(minAgo), deadline: null }, extra || {});
    };
    var needItems = calm
      ? []
      : [
          need("orch", "req-3c91d4", 29, "What budget should the coding harness get for the first real test task?", {
            context: "I suggest 20 USD. With no answer the task waits and nothing is spent.",
          }),
          // Written as agents write: Markdown with a short list and a bare link, a recommendation and five choices, so
          // the shots show the card formatted, the recommended answer first and the rest folded behind "2 more".
          need("ui", "req-7a20e8", 16, "Which page should the launch site build first?", {
            context:
              "I recommend the **home page**: the other pages link from it.\n- Home page: about a day\n- Pricing and docs: half a day each\nThe plan is at https://example.com/launch-plan. With no answer I start on the home page in 30 minutes.",
            options: ["Pricing page", "Home page", "Docs", "Blog", "Changelog"],
            recommendation: "Home page",
            deadline: at(-30),
          }),
          need("platform", "req-b5f0c2", 5, "The build host is out of disk. Delete the 40 GB of old images now?", {
            context: "I recommend deleting them: builds have failed for the last 20 minutes. With no answer the builds stay stopped and the disk keeps filling.",
            options: ["Delete now", "Keep them and add disk"],
            urgency: "critical",
            deadline: at(-20),
          }),
        ];
    return {
      tree: { ok: true, rootKey: ROOT, sessions: sessions, divisions: divisions, truncated: false },
      waiting: { ok: true, rootKey: ROOT, items: waitingItems, truncated: false },
      needs: { ok: true, rootKey: ROOT, items: needItems, truncated: false },
      entries: entries,
    };
  }

  /** The SDK's gateway over a sample: the four reads, `arc.changed` and the status, as `sdk.js` gives them. */
  function fakeSdk(data) {
    var events = {};
    var gw = {
      status: "connected",
      request: function (method, params) {
        var ok = function (payload) {
          return Promise.resolve({ ok: true, payload: payload });
        };
        if (method === "arc.tree") return ok(params.limit === 1 ? Object.assign({}, data.tree, { sessions: data.tree.sessions.slice(0, 1) }) : data.tree);
        if (method === "arc.waiting") return ok(data.waiting);
        if (method === "arc.needs") return ok(data.needs);
        if (method === "journal.query") {
          var list = data.entries.filter(function (entry) {
            return params.runtime === true || !entry.runtime;
          });
          return ok({ ok: true, scope: params.scope || "tree", project: null, entries: list.slice(0, params.limit || 20), nextCursor: null, next: null, scanned: list.length });
        }
        return Promise.resolve({ ok: false, error: { code: "UNKNOWN", message: "unknown method " + method } });
      },
      on: function (name, fn) {
        (events[name] = events[name] || []).push(fn);
        return function () {};
      },
      onStatus: function () {
        return function () {};
      },
      emit: function (name, payload) {
        (events[name] || []).forEach(function (fn) {
          fn(payload);
        });
      },
    };
    return gw;
  }

  window.__arcLiveSample = sample;
  window.__arcLiveFakeSdk = fakeSdk;
})();
