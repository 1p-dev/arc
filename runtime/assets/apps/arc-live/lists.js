/*
 * The live arc's three lists: "Running now" (the chats whose run is in progress), the journal (newest first) and
 * "Latest" (the chats that spoke last, and decisions, which this page cannot read yet). Each keeps its rows by key, so
 * a new row enters and the others move to make room.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var h = dom.h;
  var DOT = { active: "running", waiting: "warn", blocked: "bad", failed: "bad", completed: "done", stopped: "off" };
  var STATUS_WORDS = { active: "working", waiting: "waiting", blocked: "blocked", failed: "failed", completed: "finished", stopped: "stopped" };

  function dot(status) {
    return h("span", { class: "dot " + (DOT[status] || "running"), "aria-hidden": "true" });
  }

  function section(title, small) {
    var note = h("small", null, small || "");
    return { el: h("section", { class: "sec" }, h("h2", null, title, note)), note: note };
  }

  function emptyLine(words) {
    return h("p", { class: "quiet" }, words);
  }

  function mountRunning() {
    var sec = section("Running now");
    var rows = h("div", { class: "rows rows2" });
    var none = emptyLine("Nothing is running. The arc is resting.");
    sec.el.appendChild(rows);
    sec.el.appendChild(none);
    function fill(row, item) {
      row.querySelector(".t .dot").className = "dot " + (DOT[item.status] || "running");
      row.querySelector(".ln").textContent = item.line || STATUS_WORDS[item.status] || "";
      row.querySelector(".role").textContent = [item.role, item.division].filter(Boolean).join(" · ");
      row.querySelector(".since").textContent = item.since ? "since " + dom.clock(item.since) : "";
    }
    var draw = dom.keyedList(rows, {
      key: function (item) {
        return item.key;
      },
      make: function (item) {
        var row = h(
          "article",
          { class: "rr", "aria-label": item.name },
          h("div", { class: "t" }, h("h3", null, item.name), dot(item.status)),
          h("div", { class: "ln" }),
          h("div", { class: "ft" }, dom.avatar(item.name, 18), h("span", { class: "role" }), h("span", { class: "grow" }), h("span", { class: "tnum since" })),
        );
        fill(row, item);
        return row;
      },
      update: fill,
    });
    var more = h("p", { class: "quiet", hidden: true });
    sec.el.appendChild(more);
    /** The `max` that spoke last; the count says how many run in all. */
    function update(list, max) {
      sec.note.textContent = list.length ? list.length + " in flight" : "";
      none.hidden = list.length > 0;
      more.hidden = list.length <= max;
      more.textContent = "And " + (list.length - max) + " more running.";
      draw(list.slice(0, max));
    }
    return { el: sec.el, update: update };
  }

  function mountFeed() {
    var sec = section("Journal", "newest first");
    sec.el.classList.add("c-feed");
    var feed = h("ol", { class: "feed", "aria-label": "Journal, newest first" });
    var none = emptyLine("Nothing written yet.");
    sec.el.appendChild(feed);
    sec.el.appendChild(none);
    var draw = dom.keyedList(feed, {
      key: function (e) {
        return e.id;
      },
      make: function (e) {
        return h(
          "li",
          { class: "fe", "data-u": e.runtime ? "routine" : e.urgency },
          dom.avatar(e.who, 26),
          h(
            "div",
            null,
            h("p", { class: "tx" }, e.note),
            h("div", { class: "mt" }, h("b", null, e.who), h("span", null, e.division), h("span", { class: "tnum" }, dom.clock(e.at)), h("span", { class: "kd", title: STATUS_WORDS[e.status] || e.status }, dot(e.status), h("span", { class: "sr" }, STATUS_WORDS[e.status] || e.status))),
          ),
        );
      },
    });
    function update(list) {
      none.hidden = list.length > 0;
      draw(list);
    }
    return { el: sec.el, update: update };
  }

  function mountLatest() {
    var sec = section("Latest");
    var chats = h("ul", { class: "lt", "aria-label": "Latest chats" });
    var noChats = emptyLine("No chat has spoken yet.");
    var decisions = emptyLine("Decisions are not recorded where this page can read them yet.");
    sec.el.appendChild(
      h("div", { class: "lt2" }, h("div", null, h("h3", { class: "lh" }, "Latest chats"), chats, noChats), h("div", null, h("h3", { class: "lh" }, "Latest decisions"), decisions)),
    );
    function fill(row, c) {
      row.querySelector(".tm").textContent = dom.clock(c.at);
    }
    var draw = dom.keyedList(chats, {
      key: function (c) {
        return c.key;
      },
      make: function (c) {
        var row = h("li", { class: "lr" }, dom.avatar(c.name, 24), h("div", { class: "tt" }, h("span", { class: "n" }, c.name), h("small", null, [c.role, c.division].filter(Boolean).join(" · "))), h("span", { class: "tm tnum" }));
        fill(row, c);
        return row;
      },
      update: fill,
    });
    function update(list) {
      noChats.hidden = list.length > 0;
      draw(list);
    }
    return { el: sec.el, update: update };
  }

  window.ArcLiveLists = Object.freeze({ mountRunning: mountRunning, mountFeed: mountFeed, mountLatest: mountLatest });
})();
