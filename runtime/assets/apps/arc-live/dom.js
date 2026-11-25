/*
 * The live arc's DOM helpers: elements, icons, faces, keyed lists that move by FLIP, and the clock words. Text only:
 * every note and name here was written by an agent, so nothing is ever set as HTML.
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

  /** A face: the name's initials on its pastel. Decorative: the name is always written beside it. */
  function avatar(name, size) {
    return h("span", { class: "av", "aria-hidden": "true", style: "--s:" + (size || 28) + "px;--h:" + hue(name) }, initials(name));
  }

  /**
   * An agent's own face, as Arc draws it everywhere (Frank, 25 Nov 2026: the agents' real avatars, not letters): its
   * picture from the gateway (`/__avatars__/<agentId>`: the uploaded one, else the face Arc made for it, readable with
   * no sign-in, and the app's own address under its `img-src 'self'`), over the name's initials, which stay only when
   * the picture cannot load. Every page and the org chart use this one helper. Decorative: the name is written beside it.
   */
  function face(agentId, name, size) {
    var box = avatar(name, size);
    var id = typeof agentId === "string" ? agentId.trim() : "";
    if (!id || /^agent:/.test(id)) return box;
    var img = h("img", { src: "/__avatars__/" + encodeURIComponent(id), alt: "", decoding: "async", loading: "lazy" });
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

  /** "14:05", in the viewer's own time. */
  function clock(ms) {
    var d = new Date(ms);
    return pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  /** "now", "9 min ago", "3 h ago", "2 d ago". */
  function ago(ms, now) {
    var min = Math.max(0, (now - ms) / 60000);
    if (min < 1) return "now";
    if (min < 60) return Math.floor(min) + " min ago";
    if (min < 48 * 60) return Math.floor(min / 60) + " h ago";
    return Math.floor(min / 1440) + " d ago";
  }

  function enter(node) {
    if (reduce || !node.animate) return;
    node.animate([{ opacity: 0, transform: "translateY(-8px)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: EASE });
  }

  function leave(node, done) {
    if (reduce || !node.animate) return done();
    node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, easing: "ease-in", fill: "forwards" }).onfinish = done;
  }

  /** Move a box's children from where they were to where `mutate` puts them, by transform only. */
  function flip(box, mutate) {
    var kids = Array.prototype.slice.call(box.children);
    var before = kids.map(function (kid) {
      return kid.getBoundingClientRect();
    });
    mutate();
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
   * row, so the pill counts only rows not already shown. Returns `update(items)`, and `pill`, to place above the list.
   */
  function held(box, draw, key) {
    var shown = new Set();
    var pending = null;
    var timer = null;
    var pill = h("button", { type: "button", class: "held-pill", hidden: true });
    function busy() {
      return box.matches(":hover") || box.contains(document.activeElement);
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
    pill.addEventListener("click", apply);
    function update(items) {
      if (!busy()) {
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
    return { update: update, pill: pill };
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
    h: h,
    icon: icon,
    avatar: avatar,
    face: face,
    agentOfKey: agentOfKey,
    initials: initials,
    clock: clock,
    ago: ago,
    enter: enter,
    keyedList: keyedList,
    held: held,
    replay: replay,
  });
})();
