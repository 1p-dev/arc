/*
 * The live arc over time, as the lanes draw it: the scale (how many pixels a minute takes and where now stands), the
 * ruler's ticks, a mark per journal entry and a thread per task. Pure, like `model.js`: `now` is always an argument.
 */
(function () {
  "use strict";

  var model = window.ArcLiveModel;
  var MINUTE = 60000;
  /** The past the lanes show, whatever their width: "Last 30 min" is always true. */
  var WINDOW_MIN = 30;
  /** Below this track width the lanes take the phone's proportions. */
  var NARROW_TRACK = 360;
  var TERMINAL = { completed: true, failed: true, stopped: true };

  /** Where now stands on a track this wide (most of the way across, the rest the next few minutes) and a minute's width. */
  function scaleFor(trackWidth) {
    var width = Math.max(120, trackWidth || 0);
    var nowx = Math.round(width * (width < NARROW_TRACK ? 0.82 : 0.86));
    return { ppm: nowx / WINDOW_MIN, nowx: nowx, windowMin: WINDOW_MIN };
  }

  /** A tick every five minutes on the clock from `from` to `to`, every second one (the tens) labelled. */
  function ticks(from, to) {
    var step = 5 * MINUTE;
    var list = [];
    for (var at = Math.ceil(from / step) * step; at <= to; at += step) list.push({ at: at, label: at % (2 * step) === 0 });
    return list;
  }

  /** How a mark reads: by the entry's status, the runtime's own start as a chat starting work. */
  function markKind(entry, waitingIds) {
    if (entry.runtime && entry.status === "active") return "start";
    if (entry.status === "waiting") return waitingIds.has(entry.id) ? "q" : "warn";
    if (entry.status === "completed") return "done";
    if (entry.status === "failed") return "bad";
    if (entry.status === "blocked") return "block";
    if (entry.status === "stopped") return "stop";
    return "run";
  }

  function threadState(status) {
    if (status === "completed") return "done";
    if (status === "failed") return "bad";
    if (status === "stopped") return "stop";
    if (status === "waiting" || status === "blocked") return "wait";
    return "run";
  }

  /**
   * Entries, oldest first, as tasks: one per task id, and for the runtime's own rows, which name no task, one per
   * session's run. A task runs from its first entry; the entry that ends it ends it, and a later start opens another.
   */
  function tasksOf(sorted) {
    var current = new Map();
    var list = [];
    sorted.forEach(function (e) {
      var key = e.taskId ? "t:" + e.taskId : e.runtime ? "s:" + e.sessionKey : null;
      if (!key) return;
      var task = current.get(key);
      if (!task || (task.end !== null && e.status === "active")) {
        task = { key: key + "@" + e.at, start: e.at, end: null, count: 0, last: e };
        current.set(key, task);
        list.push(task);
      }
      task.count += 1;
      task.last = e;
      task.end = TERMINAL[e.status] ? e.at : null;
    });
    return list;
  }

  /**
   * The picture since `from`: a mark per entry; a thread per task (one that began and ended in a single entry has no
   * length to draw); and for a chat running now with no open thread, one from `from`, since it started before.
   */
  function timelineOf(input) {
    var index = model.indexTree(input.tree);
    var waitingIds = new Set((input.waitingItems || []).map(function (item) {
      return item.id;
    }));
    var shown = (input.entries || []).filter(function (e) {
      return e.at >= input.from && e.at <= input.now + MINUTE;
    });
    var laneOfEntry = function (e) {
      return model.laneOf(index, e.sessionKey, (e.divisions || [])[0]);
    };
    var marks = shown.map(function (e) {
      return {
        id: e.id,
        at: e.at,
        sessionKey: e.sessionKey,
        lane: laneOfEntry(e),
        kind: markKind(e, waitingIds),
        major: e.urgency === "major" || e.urgency === "emergency",
        who: model.nameOf(index.sessions.get(e.sessionKey), e),
        note: e.note,
      };
    });
    var sorted = shown.slice().sort(function (a, b) {
      return a.at - b.at || a.id - b.id;
    });
    var threads = tasksOf(sorted)
      .filter(function (task) {
        return !(task.count === 1 && task.end !== null);
      })
      .map(function (task) {
        var e = task.last;
        var state = threadState(e.status);
        return { key: task.key, lane: laneOfEntry(e), start: task.start, end: task.end, state: state, who: model.nameOf(index.sessions.get(e.sessionKey), e), note: e.note, sessionKey: e.sessionKey, before: false };
      });
    index.sessions.forEach(function (s) {
      if (s.state !== "running" || s.halted) return;
      var open = threads.some(function (t) {
        return t.sessionKey === s.key && t.end === null;
      });
      if (open) return;
      var note = s.statusLine || (s.latestEntry && s.latestEntry.note) || "";
      threads.push({ key: "r:" + s.key, lane: model.laneOf(index, s.key), start: input.from, end: null, state: "run", who: model.nameOf(s), note: note, sessionKey: s.key, before: true });
    });
    return { marks: marks, threads: slotThreads(threads, input.now) };
  }

  /**
   * Two threads that overlap on one lane would blend into one muddy bar, so each takes a slot: the lane's foot when it
   * is free over the thread's span, else its head; a third overlapping thread shares the foot.
   */
  function slotThreads(threads, now) {
    var ends = new Map();
    return threads
      .slice()
      .sort(function (a, b) {
        return a.start - b.start;
      })
      .map(function (t) {
        var taken = ends.get(t.lane) || [-Infinity, -Infinity];
        var slot = taken[0] <= t.start ? 0 : taken[1] <= t.start ? 1 : 0;
        taken[slot] = Math.max(taken[slot], t.end === null ? now : t.end);
        ends.set(t.lane, taken);
        return Object.assign({}, t, { slot: slot });
      });
  }

  window.ArcLiveTimeline = Object.freeze({
    MINUTE: MINUTE,
    WINDOW_MIN: WINDOW_MIN,
    scaleFor: scaleFor,
    ticks: ticks,
    markKind: markKind,
    tasksOf: tasksOf,
    slotThreads: slotThreads,
    timelineOf: timelineOf,
  });
})();

/*
 * The small card that says what a mark or a thread on the lanes is: when and where, who, and what they wrote. It
 * follows the pointer's hover and the keyboard's focus; a press on a mark opens its chat instead (`lanes.js`). An
 * element carries what it says as `_tip`: { meta, who, text, hint }, where `meta` may be `meta(now)`, said as it shows.
 */
(function () {
  "use strict";

  var h = window.ArcLiveDom.h;
  var card = null;

  function ensure() {
    if (card) return card;
    card = h("div", { class: "cpop", role: "tooltip", id: "arc-live-tip" });
    document.body.appendChild(card);
    return card;
  }

  function show(el) {
    var tip = el && el._tip;
    if (!tip) return;
    var box = ensure();
    box.textContent = "";
    box.appendChild(h("div", { class: "m tnum" }, typeof tip.meta === "function" ? tip.meta(Date.now()) : tip.meta));
    box.appendChild(h("b", null, tip.who));
    if (tip.text) box.appendChild(h("div", { class: "t" }, tip.text));
    if (tip.hint) box.appendChild(h("div", { class: "hint" }, tip.hint));
    box.classList.add("on");
    var r = el.getBoundingClientRect();
    var w = box.offsetWidth;
    var ht = box.offsetHeight;
    var x = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2));
    var y = r.top - ht - 8;
    if (y < 8) y = r.bottom + 8;
    box.style.transform = "translate(" + Math.round(x) + "px," + Math.round(y) + "px)";
  }

  function hide() {
    if (card) card.classList.remove("on");
  }

  function tipOf(target) {
    return target && target.closest ? target.closest("[data-tip]") : null;
  }

  document.addEventListener("pointerover", function (e) {
    var el = tipOf(e.target);
    if (el && e.pointerType !== "touch") show(el);
  });
  document.addEventListener("pointerout", function (e) {
    var el = tipOf(e.target);
    if (el && !(e.relatedTarget && el.contains(e.relatedTarget))) hide();
  });
  document.addEventListener("focusin", function (e) {
    var el = tipOf(e.target);
    if (el) show(el);
  });
  document.addEventListener("focusout", hide);
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") hide();
  });
  // A card left where its mark was is wrong once the page moves under it.
  window.addEventListener("scroll", hide, true);

  window.ArcLivePopover = Object.freeze({ hide: hide });
})();

/*
 * The lanes: one per division, time flowing left to right towards a "now" line. Each journal entry is a mark on its
 * division's lane, each task a thread along it; a new entry drops in and washes its lane, and a press on a mark opens
 * the chat that wrote it (`openChat`, the SDK's ask to the page). Positions are minutes from a
 * fixed origin (`--t`, `--s`, `--len`) times the scale (`--ppm`), and the whole picture slides by one transform
 * (`--tx`), so a step of the clock moves one layer and lays nothing out again. The ruler's ticks are clock times, as
 * an axis is labelled; a mark or a thread says its moment as a person says it (`ArcLiveDom.when`).
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var line = window.ArcLiveTimeline;
  var h = dom.h;
  var MINUTE = line.MINUTE;
  /** The origin moves forward when the picture gets this long, so positions stay small numbers. */
  var REBASE_MS = 6 * 60 * MINUTE;

  var ICON = { done: "check", bad: "x", q: "question", block: "block", stop: "pause", start: "chat" };
  var STATE_WORDS = { run: "running", wait: "waiting", done: "finished", bad: "failed", stop: "stopped" };

  /** `openChat(sessionKey)` asks the page to open a chat. */
  function mount(openChat) {
    var origin = 0;
    var scale = line.scaleFor(0);
    var trackWidth = 0;
    var lanes = [];
    var rows = new Map();
    var marks = new Map();
    var threads = new Map();
    var ruler = h("div", { class: "slide" });
    var box = h("div", { class: "lanebox noanim" });
    var empty = h("p", { class: "lane-empty", hidden: true }, h("span", null, "Nothing written in the last " + line.WINDOW_MIN + " minutes."));
    var nowLine = h("div", { class: "nowl", "aria-hidden": "true" }, h("b", null, "now"));
    box.appendChild(h("div", { class: "ruler", "aria-hidden": "true" }, h("div", { class: "rl" }, "Last " + line.WINDOW_MIN + " min"), h("div", { class: "trk" }, ruler)));
    var laneList = h("div", { class: "lanes", role: "list", "aria-label": "Divisions" });
    box.appendChild(laneList);
    box.appendChild(nowLine);
    box.appendChild(empty);
    var legend = h(
      "div",
      { class: "legend", "aria-hidden": "true" },
      legendItem("lg", "working"),
      legendItem("lg done", "finished"),
      legendItem("lg warn", "waiting"),
      legendItem("lg q", "still waiting"),
      legendItem("lg bad", "failed or blocked"),
      legendItem("lg start", "chat started"),
      legendItem("lg bar2", "a task along its lane"),
    );
    var el = h(
      "section",
      { class: "sec lanes-sec", "aria-labelledby": "lanes-heading" },
      h("h2", { id: "lanes-heading" }, "The arc, over time", h("small", null, "press a mark to open its chat")),
      box,
      legend,
    );

    function minutes(at) {
      return (at - origin) / MINUTE;
    }

    function drawLanes(next) {
      var same = next.length === lanes.length && next.every(function (lane, i) {
        return lane.id === lanes[i].id && lane.depth === lanes[i].depth;
      });
      if (!same) {
        laneList.textContent = "";
        rows.clear();
        marks.clear();
        threads.clear();
        next.forEach(function (lane) {
          var label = h("div", { class: "lab d" + lane.depth }, h("span", { class: "nm" }, lane.name));
          var slide = h("div", { class: "slide" });
          var row = h("div", { class: "lane" + (lane.gap ? " gap" : ""), role: "listitem", "data-lane": lane.id }, label, h("div", { class: "trk" }, slide));
          laneList.appendChild(row);
          rows.set(lane.id, { row: row, label: label, slide: slide });
        });
      }
      lanes = next;
      next.forEach(function (lane) {
        var r = rows.get(lane.id);
        r.row.dataset.st = lane.running.length ? "live" : "idle";
        var old = r.label.querySelectorAll(".faces, .wait");
        Array.prototype.forEach.call(old, function (node) {
          node.remove();
        });
        if (lane.running.length) {
          r.label.appendChild(
            h(
              "span",
              { class: "faces", title: lane.running.join(", ") },
              (lane.faces || []).slice(0, 3).map(function (who) {
                return dom.face(who.agentId, who.name, 16);
              }),
              h("span", { class: "sr" }, ", " + lane.running.length + " working"),
            ),
          );
        }
        if (lane.waits) {
          r.label.appendChild(h("span", { class: "wait tnum" }, h("span", { "aria-hidden": "true" }, String(lane.waits)), h("span", { class: "sr" }, ", " + lane.waits + " waiting")));
        }
      });
    }

    /** A mark's card; its time is said when the card shows (`popover.js`), so it is never stale. */
    function markTip(mark, laneName) {
      var opens = "Opens the chat with " + mark.who;
      var meta = function (now) {
        return dom.when(mark.at, now) + " · " + laneName;
      };
      return { meta: meta, who: mark.who, text: mark.note, hint: mark.kind === "q" ? "Still waiting: its task has no later entry. " + opens : opens };
    }

    /** What a mark says to a screen reader: when, who and what, its time as of `now`. */
    function labelMark(el, now) {
      var words = dom.when(el._at, now) + ", " + el._said;
      if (el.getAttribute("aria-label") !== words) el.setAttribute("aria-label", words);
    }

    function drawMarks(list, fresh, now) {
      var keep = new Set();
      list.forEach(function (mark) {
        var r = rows.get(mark.lane);
        if (!r) return;
        keep.add(mark.id);
        var laneName = laneNameOf(mark.lane);
        var el = marks.get(mark.id);
        if (!el) {
          el = h("button", {
            type: "button",
            class: "mk",
            "data-tip": "",
            onclick: function () {
              openChat(el._sessionKey);
            },
          });
          r.slide.appendChild(el);
          marks.set(mark.id, el);
          if (fresh.has(mark.id) && !dom.reduce) {
            el.classList.add("new");
            dom.replay(r.row, "wrote");
          }
        }
        el.className = "mk " + mark.kind + (mark.major ? " major" : "") + (el.classList.contains("new") ? " new" : "");
        el._at = mark.at;
        el._sessionKey = mark.sessionKey;
        el.style.setProperty("--t", minutes(mark.at).toFixed(3));
        el._said = mark.who + ": " + mark.note;
        labelMark(el, now);
        el.textContent = "";
        if (ICON[mark.kind]) el.appendChild(dom.icon(ICON[mark.kind], mark.kind === "q" ? 11 : 9, 3));
        el._tip = markTip(mark, laneName);
      });
      marks.forEach(function (el, id) {
        if (keep.has(id)) return;
        el.remove();
        marks.delete(id);
      });
    }

    function drawThreads(list, now) {
      var keep = new Set();
      list.forEach(function (t) {
        var r = rows.get(t.lane);
        if (!r) return;
        keep.add(t.key);
        var el = threads.get(t.key);
        if (!el) {
          el = h("div", { class: "th", "data-tip": "" });
          r.slide.insertBefore(el, r.slide.firstChild);
          threads.set(t.key, el);
        }
        el.dataset.s = t.state;
        el.classList.toggle("top", t.slot === 1);
        el._thread = t;
        el.style.setProperty("--s", minutes(t.start).toFixed(3));
        sizeThread(el, now);
        el._tip = { meta: threadMeta(t, laneNameOf(t.lane)), who: t.who, text: t.note, hint: "" };
      });
      threads.forEach(function (el, key) {
        if (keep.has(key)) return;
        el.remove();
        threads.delete(key);
      });
    }

    /** A thread's card line, said when the card shows: when it closed, else how long it has been in its state. */
    function threadMeta(t, laneName) {
      return function (now) {
        var when = t.end !== null ? "closed " + dom.when(t.end, now) : t.before ? "running from before this window" : STATE_WORDS[t.state] + " for " + dom.span(t.start, now);
        return laneName + " · " + when;
      };
    }

    function sizeThread(el, now) {
      var t = el._thread;
      el.style.setProperty("--len", Math.max(0.15, ((t.end !== null ? t.end : now) - t.start) / MINUTE).toFixed(3));
    }

    function laneNameOf(id) {
      for (var i = 0; i < lanes.length; i += 1) if (lanes[i].id === id) return lanes[i].name;
      return "";
    }

    /** A label needs about this much room either side of its tick: none is drawn cut by an edge or the "now" pill. */
    var LABEL_HALF = 18;

    function drawRuler(now) {
      ruler.textContent = "";
      var behind = Math.max(0, (scale.nowx - LABEL_HALF) / scale.ppm) * MINUTE;
      var ahead = Math.max(0, (trackWidth - scale.nowx - LABEL_HALF) / scale.ppm) * MINUTE;
      var pill = (2 * LABEL_HALF / scale.ppm) * MINUTE;
      line.ticks(now - behind, now + ahead).forEach(function (tick) {
        if (Math.abs(tick.at - now) < pill) return;
        ruler.appendChild(h("span", { class: "tk" + (tick.label ? "" : " minor"), style: "--m:" + minutes(tick.at).toFixed(3) }, tick.label ? dom.clock(tick.at) : "·"));
      });
    }

    /** Move the picture so `now` sits on the now line. `snap` jumps there (a resize, the first draw); a step glides. */
    function step(now, snap) {
      if (!origin || now - origin > REBASE_MS) {
        origin = Math.floor((now - 60 * MINUTE) / (10 * MINUTE)) * 10 * MINUTE;
        snap = true;
        // Everything already drawn is placed again from the new origin, in the same frame as the jump.
        marks.forEach(function (el) {
          el.style.setProperty("--t", minutes(el._at).toFixed(3));
        });
        threads.forEach(function (el) {
          el.style.setProperty("--s", minutes(el._thread.start).toFixed(3));
        });
      }
      if (snap) box.classList.add("noanim");
      box.style.setProperty("--tx", (scale.nowx - minutes(now) * scale.ppm).toFixed(2) + "px");
      box.style.setProperty("--span", Math.ceil(minutes(now) + 60));
      threads.forEach(function (el) {
        sizeThread(el, now);
      });
      marks.forEach(function (el) {
        labelMark(el, now);
      });
      drawRuler(now);
      if (snap) {
        void box.offsetWidth;
        box.classList.remove("noanim");
      }
    }

    function measure(now) {
      var track = box.querySelector(".ruler .trk");
      // Hidden or not yet laid out: the last scale stands.
      if (track && track.clientWidth) {
        trackWidth = track.clientWidth;
        scale = line.scaleFor(trackWidth);
      }
      box.style.setProperty("--ppm", scale.ppm.toFixed(3) + "px");
      box.style.setProperty("--nowx", scale.nowx + "px");
      step(now, true);
    }

    /** The whole picture from the model: lanes, marks (the ids in `fresh` drop in), threads. */
    function update(view) {
      if (!origin) step(view.now, true);
      drawLanes(view.lanes);
      drawMarks(view.marks, view.fresh, view.now);
      drawThreads(view.threads, view.now);
      empty.hidden = view.marks.length > 0 || view.threads.length > 0;
    }

    return { el: el, update: update, step: step, measure: measure };
  }

  function legendItem(className, words) {
    return h("span", null, h("i", { class: className }), words);
  }

  window.ArcLiveLanes = Object.freeze({ mount: mount });
})();
