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
