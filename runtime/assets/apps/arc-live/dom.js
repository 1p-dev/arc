/*
 * The live arc's DOM helpers: elements, icons, faces, keyed lists that move by FLIP, and the words for a time. Text
 * only: every note and name here was written by an agent, so nothing is ever set as HTML.
 */
(function () {
  "use strict";

  var EASE = "cubic-bezier(.22,1,.36,1)";
  var SVG = "http://www.w3.org/2000/svg";
  var reduce = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  /** `h("div", { class: "x" }, "text", child)`: attributes as strings, `on<event>` as listeners, children flattened. */
  function h(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (name) {
        var value = attrs[name];
        if (value == null || value === false) return;
        if (name === "class") node.className = value;
        else if (name.slice(0, 2) === "on") node.addEventListener(name.slice(2), value);
        else node.setAttribute(name, value === true ? "" : String(value));
      });
    }
    append(node, Array.prototype.slice.call(arguments, 2));
    return node;
  }

  function append(node, children) {
    children.forEach(function (child) {
      if (child == null || child === false) return;
      if (Array.isArray(child)) append(node, child);
      else node.appendChild(child.nodeType ? child : document.createTextNode(String(child)));
    });
  }

  var PATHS = {
    check: "M20 6 9 17l-5-5",
    question: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01",
    block: "M7.9 2h8.2L22 7.9v8.2L16.1 22H7.9L2 16.1V7.9zM12 8v4M12 16h.01",
    x: "M18 6 6 18M6 6l12 12",
    pause: "M10 15V9M14 15V9",
    chat: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
    arrow: "M12 19V5M5 12l7-7 7 7",
  };

  function icon(name, size, stroke) {
    var svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size || 16));
    svg.setAttribute("height", String(size || 16));
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", String(stroke || 2));
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "ic");
    var path = document.createElementNS(SVG, "path");
    path.setAttribute("d", PATHS[name] || PATHS.chat);
    svg.appendChild(path);
    return svg;
  }

  /** A name's hue, the same every time: the avatar pastels. */
  function hue(name) {
    var x = 0;
    for (var i = 0; i < name.length; i += 1) x = (x * 31 + name.charCodeAt(i)) % 360;
    return x;
  }

  function initials(name) {
    var words = name.replace(/[^\p{L}\p{N}\s]/gu, " ").trim().split(/\s+/).filter(Boolean);
    if (!words.length) return "?";
    var first = Array.from(words[0]);
    var second = words[1] ? Array.from(words[1])[0] : first[1] || "";
    return (first[0] + second).toUpperCase();
  }

  var AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

  /** A face: the name's initials on its pastel. Decorative: the name is always written beside it. */
  function avatar(name, size) {
    return h("span", { class: "av", "aria-hidden": "true", style: "--s:" + (size || 28) + "px;--h:" + hue(name) }, initials(name));
  }

  /**
   * The address of an agent's own picture (`/__avatars__/<agentId>`: the uploaded one, else the face Arc made for it,
   * readable with no sign-in, and the app's own address under its `img-src 'self'`), or "" for anything that is not an
   * agent id as the runtime makes them (`routing/session-key.ts`): never a path such as "..". `face` and the org chart's
   * boxes both ask here.
   */
  function faceSrc(agentId) {
    var id = typeof agentId === "string" ? agentId.trim() : "";
    return AGENT_ID.test(id) ? "/__avatars__/" + encodeURIComponent(id) : "";
  }

  /**
   * An agent's own face, as Arc draws it everywhere (Frank, 25 Nov 2026: the agents' real avatars, not letters): its
   * picture (`faceSrc`) over the name's initials, which stay only when the picture cannot load. Every page uses this one
   * helper. Decorative: the name is written beside it.
   */
  function face(agentId, name, size) {
    var box = avatar(name, size);
    var src = faceSrc(agentId);
    if (!src) return box;
    var img = h("img", { src: src, alt: "", decoding: "async", loading: "lazy" });
    img.addEventListener("load", function () {
      box.classList.add("has-img");
    });
    img.addEventListener("error", function () {
      img.remove();
    });
    box.appendChild(img);
    return box;
  }

  /** The agent a session key belongs to (`agent:<id>:...`), or "". */
  function agentOfKey(sessionKey) {
    var m = /^agent:([^:]+):/.exec(typeof sessionKey === "string" ? sessionKey : "");
    return m ? m[1] : "";
  }

  function pad(n) {
    return n < 10 ? "0" + n : String(n);
  }

  var DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  /** Whether `ms` is a moment a Date can hold. */
  function valid(ms) {
    return typeof ms === "number" && isFinite(ms) && !isNaN(new Date(ms).getTime());
  }

  /** "14:05", in the viewer's own time: a clock time, as the lanes' ruler marks it. */
  function clock(ms) {
    var d = new Date(ms);
    return pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  /**
   * The calendar day a moment fell on, in the viewer's own time: "today", "yesterday", "Mon 23 Nov" earlier this year,
   * else "23 Nov 2025". `when` says a day this way, and so do Activity's day lines.
   */
  function day(ms, now) {
    if (!valid(ms)) return "";
    var d = new Date(ms);
    var t = new Date(valid(now) ? now : Date.now());
    if (sameDay(d, t)) return "today";
    if (sameDay(d, new Date(t.getFullYear(), t.getMonth(), t.getDate() - 1))) return "yesterday";
    if (d.getFullYear() === t.getFullYear()) return DAYS[d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()];
    return d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear();
  }

  /**
   * A moment as a person says it, in the viewer's own time (Frank, 25 Nov 2026: human time across the live app):
   * "just now", "5 min ago", "an hour ago", "today 14:21", "yesterday 09:40", "Mon 23 Nov", "23 Nov 2025". A moment
   * after `now` (a clock out of step) is "just now". Its twin in the UI is `ui/src/lib/human-time.ts`, and a parity
   * test holds the two alike.
   */
  function when(ms, now) {
    if (!valid(ms)) return "";
    if (!valid(now)) now = Date.now();
    var min = (now - ms) / 60000;
    if (min < 1) return "just now";
    if (min < 60) return Math.floor(min) + " min ago";
    if (min < 120) return "an hour ago";
    var name = day(ms, now);
    return name === "today" || name === "yesterday" ? name + " " + clock(ms) : name;
  }

  /** The exact moment, for a hover: "Tue 25 Nov 2026, 14:21:05", in the viewer's own time. */
  function stamp(ms) {
    if (!valid(ms)) return "";
    var d = new Date(ms);
    return DAYS[d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear() + ", " + clock(ms) + ":" + pad(d.getSeconds());
  }

  /**
   * How long since `ms`, as a span and never a moment: "under a minute", "41 min", "3 h", "2 d". A hold's "for 41 min"
   * and "oldest waiting 29 min" say it.
   */
  function span(ms, now) {
    var min = Math.max(0, (now - ms) / 60000);
    if (min < 1) return "under a minute";
    if (min < 60) return Math.floor(min) + " min";
    if (min < 48 * 60) return Math.floor(min / 60) + " h";
    return Math.floor(min / 1440) + " d";
  }

  function sayTime(el, now) {
    var at = Number(el.getAttribute("data-at"));
    var words = (el.getAttribute("data-prefix") || "") + (el.hasAttribute("data-span") ? span(at, now) : when(at, now));
    if (el.textContent !== words) el.textContent = words;
  }

  /**
   * Points a `<time>` at a moment: its words are `when`'s, after `prefix` ("started "), its `datetime` the moment and
   * its title the exact stamp. With `asSpan` its words are how long since instead (`span`: a "Running for 41 min").
   * With no moment it is left empty. `retime` says it again as the clock moves on.
   */
  function setTime(el, ms, now, prefix, asSpan) {
    if (!valid(ms)) {
      ["datetime", "title", "data-at", "data-prefix", "data-span"].forEach(function (name) {
        el.removeAttribute(name);
      });
      el.textContent = "";
      return el;
    }
    el.setAttribute("datetime", new Date(ms).toISOString());
    el.setAttribute("title", stamp(ms));
    el.setAttribute("data-at", String(ms));
    el.setAttribute("data-prefix", prefix || "");
    if (asSpan) el.setAttribute("data-span", "");
    else el.removeAttribute("data-span");
    sayTime(el, now);
    return el;
  }

  /** A moment drawn as its own element: `<time datetime title>` with `when`'s words (`setTime`). */
  function time(ms, now, prefix) {
    return setTime(document.createElement("time"), ms, now, prefix);
  }

  /** Says every moment under `root` again as of `now`, so "2 min ago" does not stay put between reads. */
  function retime(root, now) {
    Array.prototype.forEach.call((root || document).querySelectorAll("time[data-at]"), function (el) {
      sayTime(el, now);
    });
  }

  function enter(node) {
    if (reduce || !node.animate) return;
    node.animate([{ opacity: 0, transform: "translateY(-8px)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: EASE });
  }

  function leave(node, done) {
    if (reduce || !node.animate) return done();
    node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, easing: "ease-in", fill: "forwards" }).onfinish = done;
  }

  /** A field's caret and selection, or null for an element that has none (a button, a choice, an input of a kind without one). */
  function selectionOf(el) {
    try {
      return typeof el.selectionStart === "number" ? [el.selectionStart, el.selectionEnd, el.selectionDirection] : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Puts focus on `el` only while this frame has the person's focus (`document.hasFocus()`). Arc frames each app and
   * hides one that takes the keyboard with no press of the person's in it, and a frame keeps its own focused element
   * after the person has gone on to type in Arc's page. So a focus call that can run later than their press or key (a
   * read, a timer, a gateway's reply) goes through here and never takes the keyboard back. A press or key in the app
   * may still call `focus` itself, in its own handler.
   */
  function focusHere(el, options) {
    if (el && typeof el.focus === "function" && document.hasFocus()) el.focus(options);
  }

  /**
   * Whether the person's focus is on something inside `box`: this frame has it (`document.hasFocus()`) and its focused
   * element is in `box`. `box.contains(document.activeElement)` alone is not enough, since a frame keeps its focused
   * element while the person types in Arc's page.
   */
  function hasFocusIn(box) {
    return !!box && document.hasFocus() && box.contains(document.activeElement);
  }

  /**
   * Runs `move`, which moves nodes about the page, and hands focus back to the element that had it, with its caret,
   * selection and scroll, if the move took it (Frank, 26 Nov 2026 09:31: nothing may take a text box from the person
   * writing in it). A browser drops focus from an element whose node is taken out and put back, though its text stays,
   * so the next keystroke went nowhere. An element the move removed for good is not followed: its row has gone. Focus
   * is given back only while this frame has the person's focus, as with `focusHere`, read before the move: a resize or
   * a read can move nodes after they have gone on to Arc's page, and focus given back then would take the keyboard.
   */
  function keepFocus(move) {
    var el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement || !document.hasFocus()) return move();
    var selection = selectionOf(el);
    var scroll = [el.scrollTop, el.scrollLeft];
    var result = move();
    if (el.isConnected && document.activeElement !== el && typeof el.focus === "function") {
      el.focus({ preventScroll: true });
      if (selection && el.setSelectionRange) {
        try {
          el.setSelectionRange(selection[0], selection[1], selection[2] || "none");
        } catch (e) {
          /* a field whose kind changed under it keeps the caret the browser gives it */
        }
      }
      el.scrollTop = scroll[0];
      el.scrollLeft = scroll[1];
    }
    return result;
  }

  /** Move a box's children from where they were to where `mutate` puts them, by transform only. */
  function flip(box, mutate) {
    var kids = Array.prototype.slice.call(box.children);
    var before = kids.map(function (kid) {
      return kid.getBoundingClientRect();
    });
    // A row moved to its new place is taken out and put back: what had focus in it keeps it.
    keepFocus(mutate);
    if (reduce) return;
    kids.forEach(function (kid, i) {
      if (!kid.isConnected || !kid.animate) return;
      var now = kid.getBoundingClientRect();
      var dx = before[i].left - now.left;
      var dy = before[i].top - now.top;
      if (dx || dy) kid.animate([{ transform: "translate(" + dx + "px," + dy + "px)" }, { transform: "none" }], { duration: 220, easing: EASE });
    });
  }

  /** A list kept by key: new items enter, gone ones leave, the rest move to their new places. */
  function keyedList(box, spec) {
    var nodes = new Map();
    var leaving = new Map();
    var first = true;
    return function (items) {
      var keep = new Set(items.map(spec.key));
      var fresh = [];
      flip(box, function () {
        items.forEach(function (item, i) {
          var key = spec.key(item);
          var node = nodes.get(key) || leaving.get(key);
          if (leaving.has(key)) {
            // Back before it had gone: the same row stays, never a second copy beside the first.
            leaving.delete(key);
            nodes.set(key, node);
            if (node.getAnimations) node.getAnimations().forEach(function (a) {
              a.cancel();
            });
            node.style.pointerEvents = "";
          }
          if (!node) {
            node = spec.make(item);
            nodes.set(key, node);
            fresh.push(node);
          } else if (spec.update) spec.update(node, item);
          if (box.children[i] !== node) box.insertBefore(node, box.children[i] || null);
        });
        nodes.forEach(function (node, key) {
          if (keep.has(key)) return;
          nodes.delete(key);
          leaving.set(key, node);
          node.style.pointerEvents = "none";
          leave(node, function () {
            if (leaving.get(key) !== node) return;
            leaving.delete(key);
            node.remove();
          });
        });
      });
      // The first draw is history: it lands settled.
      if (!first) fresh.forEach(enter);
      first = false;
    };
  }

  /** How long a list waits after the pointer leaves it, or focus goes, before it takes what it held. */
  var HOLD_AFTER_MS = 400;

  /**
   * A list that never moves under the person: while the pointer is over it, or focus is inside it (a row being read, a
   * field being typed in, a button about to be pressed), what arrives is held, and a pill says how many new rows wait.
   * It is drawn when they leave (after `HOLD_AFTER_MS`), or at once from the pill (Frank, 23 Nov 2026: the screen never
   * moves under someone typing or tapping). `draw(items)` is the list's own drawing (a `keyedList`); `key(item)` names a
   * row, so the pill counts only rows not already shown. Returns `update(items, now)`, and `pill`, to place above the
   * list; `now` draws at once whatever the pointer or focus, for a change the person asked for (a group they opened).
   */
  function held(box, draw, key) {
    var shown = new Set();
    var pending = null;
    var timer = null;
    var pill = h("button", { type: "button", class: "held-pill", hidden: true });
    function busy() {
      return box.matches(":hover") || box.contains(document.activeElement) || typing();
    }
    function apply() {
      timer = null;
      if (!pending) return;
      var items = pending;
      pending = null;
      pill.hidden = true;
      shown = new Set(items.map(key));
      draw(items);
    }
    function later() {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(function () {
        if (busy()) return later();
        apply();
      }, HOLD_AFTER_MS);
    }
    box.addEventListener("pointerleave", later);
    box.addEventListener("focusout", later);
    pill.addEventListener("click", function () {
      apply();
      // The pill hides itself: focus goes to the first thing in the list it opened, never lost to the page.
      var first = box.querySelector("button, input, [tabindex]");
      if (first) first.focus();
    });
    /** Forget a row the person removed themselves (an answered question), so a held read cannot bring it back. */
    function drop(k) {
      shown.delete(k);
      if (!pending) return;
      pending = pending.filter(function (item) {
        return key(item) !== k;
      });
    }
    function update(items, now) {
      if (now || !busy()) {
        pending = items;
        return apply();
      }
      pending = items;
      var fresh = items.filter(function (item) {
        return !shown.has(key(item));
      }).length;
      pill.hidden = fresh === 0;
      pill.textContent = fresh === 1 ? "1 new" : fresh + " new";
      later();
    }
    return { update: update, pill: pill, drop: drop };
  }

  /**
   * Whether the person is typing anywhere on the page: then every held list holds, since a list that grows above the
   * box moves it down (ui-motion: nothing beside or below a change moves).
   */
  function typing() {
    var el = document.activeElement;
    return !!el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !el.readOnly));
  }

  /**
   * Open or close a part in place, its height moving through the measured content (ui-motion: a disclosure's body
   * animates its height; under reduced motion it just shows).
   */
  /** What takes room above and below a part besides its content: all of it moves with the height in `reveal`. */
  var BOX_SIDES = ["marginTop", "marginBottom", "paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"];

  function reveal(part, open) {
    if (part.getAnimations) part.getAnimations().forEach(function (a) {
      a.cancel();
    });
    if (reduce || !part.animate) {
      part.hidden = !open;
      return;
    }
    part.hidden = false;
    // Its whole laid-out height (the border box: scrollHeight leaves out borders) and every margin, padding and border
    // it has grow from nothing together and shrink to nothing together. A padding that stayed while the height reached
    // 0 was the jump at the end of a close, and at the start of an open (Frank, 25 Nov 2026 15:10).
    var style = window.getComputedStyle(part);
    var full = { height: part.offsetHeight + "px", opacity: 1 };
    var none = { height: "0px", opacity: 0 };
    BOX_SIDES.forEach(function (name) {
      full[name] = style[name];
      none[name] = "0px";
    });
    part.style.overflow = "hidden";
    part.animate(open ? [none, full] : [full, none], { duration: 180, easing: EASE }).onfinish = function () {
      part.style.overflow = "";
      if (!open) part.hidden = true;
    };
  }

  /** Play a one-off class again (a wash, a ring): remove, reflow, add. */
  function replay(node, className) {
    if (reduce || !node) return;
    node.classList.remove(className);
    void node.offsetWidth;
    node.classList.add(className);
  }

  window.ArcLiveDom = Object.freeze({
    reduce: reduce,
    focusHere: focusHere,
    hasFocusIn: hasFocusIn,
    keepFocus: keepFocus,
    h: h,
    icon: icon,
    avatar: avatar,
    face: face,
    faceSrc: faceSrc,
    agentOfKey: agentOfKey,
    initials: initials,
    clock: clock,
    day: day,
    when: when,
    stamp: stamp,
    span: span,
    time: time,
    setTime: setTime,
    retime: retime,
    enter: enter,
    keyedList: keyedList,
    held: held,
    reveal: reveal,
    replay: replay,
  });
})();
