/*
 * What the live arc's Activity tab shows, decided from what it read (`activity.js` reads and draws it): the journal's
 * own filters for a read, the one filter the journal cannot apply (the management chat's lane), the rows with a line
 * before each day, the Division and Person choices, and the line that says what the list is when it says nothing
 * itself. Pure: no DOM and no clock of its own (`now` is an argument), so the tests run it as it is. Names, divisions
 * and titles come from `ArcLiveModel`, as every page of the app gives them: never an id.
 */
(function () {
  "use strict";

  var model = window.ArcLiveModel;

  /** Entries per read of the list, and of a task's history (the journal's most is 100). */
  var PAGE = 50;
  var TASK_LIMIT = 100;
  /** Pages one read may go on to while a filter the journal cannot apply has kept nothing yet (the management chat's). */
  var FILL_PAGES = 3;
  /** The journal's most for a search (`journal.query`'s `text`). */
  var TEXT_MAX = 200;
  /** The Division choice for the management chat's lane, which is no division: not a division id's shape. */
  var MANAGEMENT = ":management";

  /** `lists.js`'s dots and words, which it keeps to itself, so the two pages say a status alike. */
  var DOT = { active: "running", waiting: "warn", blocked: "bad", failed: "bad", completed: "done", stopped: "off" };
  var STATUS_WORDS = { active: "working", waiting: "waiting", blocked: "blocked", failed: "failed", completed: "finished", stopped: "stopped" };

  /** The status choices, each the journal's own `status`; All names none. */
  var STATUSES = [
    { status: null, name: "All" },
    { status: "active", name: "Working" },
    { status: "waiting", name: "Waiting" },
    { status: "blocked", name: "Blocked" },
    { status: "completed", name: "Done" },
    { status: "failed", name: "Failed" },
  ];
  /** The kinds the journal keeps (`journal.query`'s `kind`): where someone's work stands, and something that happened. */
  var KINDS = [
    { value: "", name: "All kinds" },
    { value: "status", name: "Updates" },
    { value: "event", name: "Events" },
  ];
  var DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  function dotOf(status) {
    return DOT[status] || "running";
  }

  function wordOf(status) {
    return STATUS_WORDS[status] || status || "";
  }

  /** An entry's short title (`ArcLiveModel.titleOf`), else its status word, so a row is never blank. */
  function titleOf(e) {
    return model.titleOf(e) || wordOf(e && e.status);
  }

  /** The filters a page starts with: everything. */
  function noFilters() {
    return { status: null, kind: "", division: "", who: "", notable: false, text: "" };
  }

  function filtered(f) {
    return f.status !== null || f.kind !== "" || f.division !== "" || f.who !== "" || f.notable || f.text !== "";
  }

  /** The search box's words as the journal takes them: no control characters, and trimmed (the box holds its most). */
  function searchText(raw) {
    return String(raw || "")
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
      .trim()
      .slice(0, TEXT_MAX)
      .trim();
  }

  /** The journal's own filters for a read of the list, from the filters chosen. */
  function paramsOf(filters, chat, cursor) {
    var params = { sessionKey: chat, scope: "tree", history: true, runtime: true, limit: PAGE };
    if (filters.status) params.status = filters.status;
    if (filters.kind) params.kind = filters.kind;
    if (filters.division && filters.division !== MANAGEMENT) params.division = filters.division;
    if (filters.who) params.who = filters.who;
    if (filters.notable) params.minUrgency = "notable";
    if (filters.text) params.text = filters.text;
    if (cursor) params.cursor = cursor;
    return params;
  }

  /** A task's every entry: the read behind a row's task history. */
  function taskParams(chat, taskId) {
    return { sessionKey: chat, scope: "tree", taskId: taskId, history: true, runtime: true, limit: TASK_LIMIT };
  }

  /** What the journal cannot filter, kept here: the management chat's lane is in no division, so it has no id. */
  function keeperOf(tree, filters) {
    if (filters.division !== MANAGEMENT) {
      return function () {
        return true;
      };
    }
    var index = model.indexTree(tree);
    return function (e) {
      return model.laneOf(index, e.sessionKey, (e.divisions || [])[0]) === model.TOP;
    };
  }

  function sorted(list) {
    return list.slice().sort(function (a, b) {
      return b.at - a.at || b.id - a.id;
    });
  }

  /** Two reads of the journal as one list, newest first; the later read's copy of an entry wins (its task moved on). */
  function union(had, got) {
    var byId = new Map();
    had.concat(got).forEach(function (e) {
      byId.set(e.id, e);
    });
    return sorted(Array.from(byId.values()));
  }

  /** A day in the viewer's own time, as a key. */
  function dayKey(ms) {
    var d = new Date(ms);
    return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
  }

  /** "Today", "Yesterday", else "Mon 23 Nov" (with the year when it is not this one). */
  function dayName(ms, now) {
    var d = new Date(ms);
    var today = new Date(now);
    if (dayKey(ms) === dayKey(now)) return "Today";
    if (dayKey(ms) === dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).getTime())) return "Yesterday";
    var name = DAYS[d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()];
    return d.getFullYear() === today.getFullYear() ? name : name + " " + d.getFullYear();
  }

  /** A division as a person reads it: its name, never its id. */
  function divisionLabel(name) {
    return model.shownName(name) || "Unnamed division";
  }

  /**
   * The rows of the list: a line before each day's first, then each entry with its title, who wrote it and in which
   * division (`ArcLiveModel.feedOf`, as the Now tab's journal names them).
   */
  function itemsOf(tree, list) {
    var feed = model.feedOf(tree, list, list.length);
    var items = [];
    var day = null;
    list.forEach(function (e, i) {
      var key = dayKey(e.at);
      if (key !== day) items.push({ day: true, key: "d:" + key, at: e.at });
      day = key;
      items.push({ day: false, key: "e:" + e.id, e: e, who: feed[i].who, division: feed[i].division ? divisionLabel(feed[i].division) : "", title: titleOf(e) });
    });
    return items;
  }

  /** Who wrote each of `list`, by name, in its order. */
  function namesOf(tree, list) {
    return model.feedOf(tree, list, list.length).map(function (row) {
      return row.who;
    });
  }

  /** The Division choices: the management chat's lane and every division, in the order the Now tab's lanes take. */
  function divisionChoices(tree) {
    var choices = [{ value: "", name: "All divisions" }];
    model.lanesOf(tree, []).forEach(function (lane) {
      choices.push(lane.id === model.TOP ? { value: MANAGEMENT, name: lane.name } : { value: lane.id, name: divisionLabel(lane.name) });
    });
    return choices;
  }

  /**
   * The Person choices: each chat of the tree by its name, its value the chat's key (the journal's `who` takes one).
   * Two chats of one name are told apart by their division, and by a number when they share that too.
   */
  function personChoices(tree) {
    var index = model.indexTree(tree);
    var lanes = new Map();
    model.lanesOf(tree, []).forEach(function (lane) {
      lanes.set(lane.id, divisionLabel(lane.name));
    });
    var people = ((tree && tree.sessions) || []).map(function (s) {
      return { key: s.key, name: model.nameOf(s, null, index.names), division: lanes.get(model.laneOf(index, s.key)) };
    });
    var count = new Map();
    people.forEach(function (p) {
      count.set(p.name, (count.get(p.name) || 0) + 1);
    });
    var seen = new Map();
    return [{ value: "", name: "Everyone" }].concat(
      people.map(function (p) {
        var name = count.get(p.name) > 1 ? p.name + " · " + p.division : p.name;
        var times = (seen.get(name) || 0) + 1;
        seen.set(name, times);
        return { value: p.key, name: times > 1 ? name + " (" + times + ")" : name };
      }),
    );
  }

  /** A message to end a sentence with: without its own full stop, so the line has one. */
  function said(message) {
    return String(message || "No answer.").replace(/[.\s]+$/, "") + ".";
  }

  /**
   * The one line that says what the list is when the list says nothing itself, else "". `at` is the page's state:
   * `phase` ("waiting" for an arc or a connection, "reading" its first page, "ready"), `failure`, `count` (rows the
   * list has), `more` (older entries the journal still has) and `filtered`.
   */
  function stateWords(at) {
    if (at.failure) return "The journal could not be read: " + said(at.failure);
    if (at.phase === "waiting") return "Waiting for the arc.";
    if (at.count) return "";
    if (at.phase === "reading") return "Reading the journal…";
    if (at.phase !== "ready") return "";
    if (!at.filtered) return at.more ? "Nothing written in the newest entries." : "Nothing written yet.";
    return at.more ? "Nothing matches these filters in the newest entries." : "Nothing matches these filters.";
  }

  window.ArcLiveActivityModel = Object.freeze({
    PAGE: PAGE,
    FILL_PAGES: FILL_PAGES,
    TEXT_MAX: TEXT_MAX,
    MANAGEMENT: MANAGEMENT,
    STATUSES: STATUSES,
    KINDS: KINDS,
    dotOf: dotOf,
    wordOf: wordOf,
    titleOf: titleOf,
    noFilters: noFilters,
    filtered: filtered,
    searchText: searchText,
    paramsOf: paramsOf,
    taskParams: taskParams,
    keeperOf: keeperOf,
    sorted: sorted,
    union: union,
    dayKey: dayKey,
    dayName: dayName,
    itemsOf: itemsOf,
    namesOf: namesOf,
    divisionChoices: divisionChoices,
    personChoices: personChoices,
    said: said,
    stateWords: stateWords,
  });
})();
