"use strict";
// Injected on demand, only into tabs Claude uses. Runs once per document.
// The flag lives on the script's own global, so a reloaded extension starts afresh in open tabs.
if (!globalThis.claudeBridge) {
  globalThis.claudeBridge = true;

  const FRAME = browser.runtime.getFrameId(window);
  const squash = (s) => (s ?? "").replace(/\s+/g, " ").trim();
  const short = (s, n = 200) => (s.length > n ? s.slice(0, n) + "…" : s);

  // ---------- element refs ----------

  const byRef = new Map();
  const refs = new WeakMap();
  const refOf = (el) => {
    if (!refs.has(el)) {
      const ref = FRAME ? `ref_${FRAME}_${byRef.size + 1}` : `ref_${byRef.size + 1}`;
      refs.set(el, ref);
      byRef.set(ref, new WeakRef(el));
    }
    return refs.get(el);
  };
  const byId = (ref) => {
    const el = byRef.get(ref)?.deref();
    if (!el?.isConnected) throw new Error(`${ref} is no longer on the page. Read the page again.`);
    return el;
  };

  // ---------- accessibility tree ----------

  const SKIP = new Set(["script", "style", "noscript", "template", "head", "link", "meta"]);
  const TAG_ROLE = {
    button: "button", summary: "button", select: "combobox", textarea: "textbox", option: "option",
    img: "image", h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading",
    nav: "navigation", main: "main", header: "banner", footer: "contentinfo", aside: "complementary",
    form: "form", dialog: "dialog", ul: "list", ol: "list", li: "listitem", table: "table", tr: "row",
    td: "cell", th: "columnheader", iframe: "iframe", video: "video", audio: "audio", label: "label",
  };
  const INPUT_ROLE = {
    button: "button", submit: "button", reset: "button", image: "button", checkbox: "checkbox", radio: "radio",
    range: "slider", number: "spinbutton", search: "searchbox", file: "file input",
  };
  const INTERACTIVE = new Set([
    "button", "link", "textbox", "searchbox", "combobox", "listbox", "checkbox", "radio", "switch", "slider",
    "spinbutton", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "option", "treeitem", "file input", "clickable",
  ]);
  const NAMED_BY_CONTENT = new Set([...INTERACTIVE, "heading", "label"].filter((r) => !["combobox", "listbox", "textbox"].includes(r)));

  const kids = (n) => {
    if (n.localName === "slot" && n.assignedNodes().length) return n.assignedNodes();
    return (n.openOrClosedShadowRoot ?? n).childNodes;
  };

  function roleOf(el, style) {
    const explicit = el.getAttribute("role")?.split(" ")[0];
    if (explicit && explicit !== "presentation" && explicit !== "none") return explicit;
    if (el.localName === "a" && el.hasAttribute("href")) return "link";
    if (el.localName === "input") return INPUT_ROLE[el.type] ?? "textbox";
    if (TAG_ROLE[el.localName]) return TAG_ROLE[el.localName];
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return "textbox";
    const parent = el.parentElement;
    if (el.hasAttribute("onclick") || el.tabIndex >= 0 || (style.cursor === "pointer" && parent && getComputedStyle(parent).cursor !== "pointer"))
      return "clickable";
    return null;
  }

  function nameOf(el, role) {
    const root = el.getRootNode();
    const labelledby = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).map((id) => id && root.getElementById?.(id)?.textContent).filter(Boolean).join(" ");
    const button = el.localName === "input" && role === "button";
    return squash(
      labelledby || el.getAttribute("aria-label") || [...(el.labels ?? [])].map((l) => l.innerText).join(" ") || el.getAttribute("alt") ||
        (button && el.value) || (NAMED_BY_CONTENT.has(role) && (el.innerText ?? el.textContent)) || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name"),
    );
  }

  function detailsOf(el, role) {
    const d = [];
    if (role === "link") d.push(`href=${short(el.getAttribute("href") ?? "")}`);
    if (role === "heading" && /^h\d$/.test(el.localName)) d.push(`level=${el.localName[1]}`);
    if (el.localName === "input" && role === "textbox" && el.type !== "text") d.push(`type=${el.type}`);
    if (isSecret(el)) d.push(el.value ? "(filled)" : "(empty)");
    else if (el.localName === "select") d.push(`value=${JSON.stringify(squash(el.selectedOptions[0]?.text))}`);
    else if (["input", "textarea"].includes(el.localName) && !["button", "checkbox", "radio", "file input"].includes(role) && el.value) d.push(`value=${JSON.stringify(short(el.value))}`);
    else if (el.type === "file" && el.files?.length) d.push(`files=${JSON.stringify([...el.files].map((f) => f.name))}`);
    if (el.checked || el.getAttribute("aria-checked") === "true") d.push("(checked)");
    if (el.selected || el.getAttribute("aria-selected") === "true") d.push("(selected)");
    if (el.disabled || el.getAttribute("aria-disabled") === "true") d.push("(disabled)");
    const expanded = el.getAttribute("aria-expanded");
    if (expanded) d.push(expanded === "true" ? "(expanded)" : "(collapsed)");
    return d;
  }

  /** Lines of the tree; an iframe adds { frame, indent, depthLeft } for the background script to fill in. */
  function readPage({ filter, ref_id, depth, textRefs }) {
    const out = [];
    const max = depth ?? Infinity; // Infinity may arrive as null
    const only = filter === "interactive";
    const visit = (n, level, noText) => {
      if (level > max) return;
      const indent = "  ".repeat(level);
      if (n.nodeType === Node.TEXT_NODE) {
        const t = squash(n.data);
        if (t && !noText && !only && (!n.parentElement || getComputedStyle(n.parentElement).visibility === "visible"))
          out.push(`${indent}- text ${JSON.stringify(t)}${textRefs && n.parentElement ? ` [${refOf(n.parentElement)}]` : ""}`);
        return;
      }
      if (n.nodeType !== Node.ELEMENT_NODE || SKIP.has(n.localName)) return;
      const style = getComputedStyle(n);
      if (style.display === "none" || (style.display !== "contents" && !n.checkVisibility() && n.localName !== "option")) return;
      const role = style.visibility === "visible" ? roleOf(n, style) : null;
      const shown = role && (!only || INTERACTIVE.has(role));
      if (shown) {
        const name = short(nameOf(n, role));
        out.push([`${indent}- ${role}`, name && JSON.stringify(name), `[${refOf(n)}]`, ...detailsOf(n, role)].filter(Boolean).join(" "));
        if (name && NAMED_BY_CONTENT.has(role)) noText = true;
      }
      const next = shown ? level + 1 : level;
      if (n.localName === "iframe") {
        const { width, height } = n.getBoundingClientRect();
        const frame = browser.runtime.getFrameId(n);
        if (width > 5 && height > 5 && frame > 0 && next <= max) out.push({ frame, indent: "  ".repeat(next), depthLeft: max - next });
        return;
      }
      if (n.localName === "textarea") return;
      for (const k of kids(n)) visit(k, next, noText);
    };
    visit(ref_id ? byId(ref_id) : document.body ?? document.documentElement, 0, false);
    return out;
  }

  // ---------- what the user sees: cursor, glow, stop button ----------

  const pause = (ms) =>
    new Promise((r) => {
      if (!document.hidden) return setTimeout(r, ms);
      // Background tabs slow timers to one tick a second. Nobody is watching: just let the page react.
      const c = new MessageChannel();
      c.port1.onmessage = r;
      c.port2.postMessage(0);
    });

  const CALM = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Built without innerHTML or <style>, which a page's CSP could block.
  const overlay = {
    host: null,
    at: null,
    build() {
      const add = (parent, name, css) => {
        const el = document.createElement(name);
        el.style.cssText = css;
        parent.append(el);
        return el;
      };
      this.host = document.createElement("claude-overlay");
      this.host.style.cssText = "all:initial;position:fixed;inset:0;width:auto;height:auto;background:none;overflow:hidden;pointer-events:none;z-index:2147483647";
      this.host.popover = "manual"; // the top layer keeps it above modal dialogs
      const root = this.host.attachShadow({ mode: "closed" });

      const glow = add(root, "div", "position:absolute;inset:0;box-shadow:inset 0 0 26px 5px rgba(217,119,87,.8)");
      if (!CALM) glow.animate([{ opacity: 0.45 }, { opacity: 1 }], { duration: 1200, direction: "alternate", iterations: Infinity, easing: "ease-in-out" });

      this.cursor = add(root, "div", "position:absolute;left:0;top:0;opacity:0");
      this.ring = add(this.cursor, "div", "position:absolute;left:-22px;top:-22px;width:44px;height:44px;border-radius:50%;background:rgba(217,119,87,.55);opacity:0");
      const NS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(NS, "svg");
      const arrow = document.createElementNS(NS, "path");
      for (const [k, v] of Object.entries({ width: 26, height: 30, viewBox: "0 0 26 30" })) svg.setAttribute(k, v);
      for (const [k, v] of Object.entries({ d: "M2 2V23L7.5 18L11.5 27L15.5 25.2L11.6 16.5H19Z", fill: "#d97757", stroke: "#fff", "stroke-width": 2, "stroke-linejoin": "round" })) arrow.setAttribute(k, v);
      svg.style.cssText = "position:absolute;left:-2px;top:-2px;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))"; // the tip is at 0,0
      svg.append(arrow);
      this.cursor.append(svg);

      const stop = add(root, "button", "position:absolute;bottom:18px;left:50%;transform:translateX(-50%);pointer-events:auto;cursor:pointer;padding:9px 18px;border:1px solid rgba(217,119,87,.7);border-radius:10px;background:#faf9f5;color:#3d3929;font:500 14px system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.25)");
      stop.textContent = browser.i18n.getMessage("stop");
      stop.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        this.hide();
        browser.runtime.sendMessage({ stop: true });
      });
    },
    show() {
      if (FRAME || !document.body) return false;
      if (!this.host) this.build();
      if (!this.host.isConnected) document.documentElement.append(this.host);
      if (this.host.style.display !== "block") {
        this.host.style.display = "block";
        // Every screenshot hides the overlay for a moment; fading back in turns that blink into a soft pulse.
        if (!CALM) this.host.animate([{ opacity: 0 }, { opacity: 1 }], 350);
      }
      const open = this.host.matches(":popover-open");
      if (open && document.querySelectorAll(":modal, :popover-open").length > 1) this.host.hidePopover(); // reopening puts it on top again
      if (!this.host.matches(":popover-open")) this.host.showPopover();
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.hide(), 10_000);
      return true;
    },
    hide() {
      if (this.host) this.host.style.display = "none";
    },
    async move(x, y, { press, jump } = {}) {
      if (!this.show()) return;
      const [x0, y0] = this.at ?? [innerWidth / 2, innerHeight / 2];
      const to = `translate(${x}px, ${y}px)`;
      this.at = [x, y];
      this.cursor.style.opacity = 1;
      this.cursor.style.transform = to;
      if (!jump && !CALM && !document.hidden) {
        const duration = Math.min(450, Math.max(120, Math.hypot(x - x0, y - y0) * 0.6));
        this.cursor.animate([{ transform: `translate(${x0}px, ${y0}px)` }, { transform: to }], { duration, easing: "ease-in-out" });
        await pause(duration);
      }
      if (press) this.ring.animate([{ transform: "scale(.2)", opacity: 1 }, { transform: "scale(1)", opacity: 0 }], { duration: 450, easing: "ease-out" });
    },
  };

  /** Moves the visible cursor. An iframe asks the top frame to draw it, in screen coordinates. */
  const point = (x, y, opts) =>
    FRAME
      ? browser.runtime.sendMessage({ cursor: { x: x + window.mozInnerScreenX, y: y + window.mozInnerScreenY, opts } }).catch(() => {})
      : overlay.move(x, y, opts);

  // ---------- mouse ----------

  const deepest = (x, y) => {
    let el = document.elementsFromPoint(x, y).find((e) => e !== overlay.host);
    for (let inner; (inner = el?.openOrClosedShadowRoot?.elementFromPoint(x, y)) && inner !== el; ) el = inner;
    return el;
  };

  // In a background tab Firefox brings a field that was just filled into view only with the next frame,
  // up to a second later. That would undo a scroll made before it, so the scroll waits for the frame.
  // ponytail: a field inside an iframe does not hold back scrolls of the outer page
  let filled = Promise.resolve();
  const FILLS = new Set(["type", "key", "form_input"]);
  const nextFrame = () => new Promise((resolve) => (requestAnimationFrame(resolve), setTimeout(resolve, 1500)));

  /**
   * Scrolls the containers of el with run(behavior) and waits for the end. Instant when nobody is watching.
   * run must lead to the same place when repeated: it is called again, without animation, if the
   * animation does not finish (the tab gets hidden, frames stop coming).
   */
  function glide(run, el) {
    if (document.hidden) return filled.then(() => run("instant"));
    if (CALM) return run("instant");
    return new Promise((resolve) => {
      const chain = new Set();
      for (let n = el; n; n = n.openOrClosedAssignedSlot ?? n.parentNode ?? n.host) chain.add(n);
      // scroll events do not leave a shadow tree, so listen in each one
      const roots = [...chain].filter((n) => n.nodeType === Node.DOCUMENT_NODE || n.nodeType === Node.DOCUMENT_FRAGMENT_NODE);
      const deadline = performance.now() + 2500;
      const moving = new Set();
      let timer;
      const finish = (cut) => {
        clearTimeout(timer);
        for (const type of ["scroll", "scrollend"]) for (const r of roots) r.removeEventListener(type, onScroll, true);
        document.removeEventListener("visibilitychange", onHide);
        if (cut) run("instant");
        resolve();
      };
      const wait = (ms, cut) => {
        clearTimeout(timer);
        timer = setTimeout(finish, ms, cut);
      };
      const onScroll = ({ type, target }) => {
        if (!chain.has(target)) return;
        if (type === "scroll") {
          moving.add(target);
          wait(deadline - performance.now(), true);
        } else {
          moving.delete(target);
          // A short wait, because this can be the end of an earlier scroll; ours would cancel it by moving on.
          if (!moving.size) wait(50, false);
        }
      };
      const onHide = () => document.hidden && finish(true);
      for (const type of ["scroll", "scrollend"]) for (const r of roots) r.addEventListener(type, onScroll, true);
      document.addEventListener("visibilitychange", onHide);
      wait(200, true); // no movement at all: probably there already
      run("smooth");
    });
  }

  const center = (el) => {
    const r = el.getClientRects()[0] ?? el.getBoundingClientRect();
    return [r.x + r.width / 2, r.y + r.height / 2];
  };

  /** Brings el to the middle of the screen, unless it can be seen already. */
  async function reveal(el, always) {
    // Inside an iframe the hit test says nothing about the outer page, so always scroll there.
    if (!always && !FRAME && el.contains(deepest(...center(el)))) return;
    await Promise.all([
      glide((behavior) => el.scrollIntoView({ block: "center", inline: "nearest", behavior }), el),
      FRAME && browser.runtime.sendMessage({ settle: true }).catch(() => {}), // the outer page moves too
    ]);
  }

  /** Where an action lands: { el, x, y }, or { frame, patch } when that is inside an iframe. */
  function target({ ref, coordinate }) {
    let el, x, y;
    if (ref) {
      el = byId(ref);
      [x, y] = center(el);
      const hit = deepest(x, y);
      if (hit && el.contains(hit)) el = hit;
    } else {
      if (coordinate?.length !== 2) throw new Error("Give ref or coordinate.");
      [x, y] = coordinate;
      el = deepest(x, y);
      if (!el) throw new Error(`Nothing at (${Math.round(x)}, ${Math.round(y)}): it is outside the viewport.`);
    }
    if (el.localName === "iframe") {
      const r = el.getBoundingClientRect();
      return { frame: browser.runtime.getFrameId(el), patch: { ref: undefined, coordinate: [x - r.x - el.clientLeft, y - r.y - el.clientTop] } };
    }
    return { el, x, y };
  }

  /** Scrolls to the target, moves the cursor there, then looks again: the page may have changed meanwhile. */
  async function aim(msg, opts) {
    if (msg.ref) await reveal(byId(msg.ref));
    const t = target(msg);
    if (t.frame) return t;
    await point(t.x, t.y, opts);
    return target(msg);
  }

  const mods = (s = "") => {
    const set = new Set(s.toLowerCase().split("+"));
    return {
      ctrlKey: set.has("ctrl") || set.has("control"), shiftKey: set.has("shift"), altKey: set.has("alt"),
      metaKey: ["cmd", "meta", "win", "windows"].some((k) => set.has(k)),
    };
  };

  function fire(el, type, x, y, init = {}) {
    const Ctor = type.startsWith("pointer") ? PointerEvent : type === "wheel" ? WheelEvent : MouseEvent;
    return el.dispatchEvent(new Ctor(type, {
      bubbles: !/(enter|leave)$/.test(type), cancelable: true, composed: true, view: window, clientX: x, clientY: y,
      screenX: x + window.mozInnerScreenX, screenY: y + window.mozInnerScreenY,
      ...(type.startsWith("pointer") && { pointerId: 1, pointerType: "mouse", isPrimary: true }), ...init,
    }));
  }

  let hovered = null;
  function moveTo(el, x, y, init) {
    if (hovered !== el) {
      if (hovered?.isConnected) {
        for (const t of ["pointerout", "mouseout"]) fire(hovered, t, x, y, { relatedTarget: el });
        for (let e = hovered; e && !e.contains(el); e = e.parentElement) for (const t of ["pointerleave", "mouseleave"]) fire(e, t, x, y);
      }
      for (const t of ["pointerover", "mouseover"]) fire(el, t, x, y);
      for (let e = el; e && !e.contains(hovered); e = e.parentElement) for (const t of ["pointerenter", "mouseenter"]) fire(e, t, x, y);
      hovered = el;
    }
    for (const t of ["pointermove", "mousemove"]) fire(el, t, x, y, init);
  }

  const isText = (el) => el?.localName === "textarea" || (el?.localName === "input" && !INPUT_ROLE[el.type]?.match(/button|checkbox|radio|slider|file/));

  function active() {
    let el = document.activeElement;
    while (el?.openOrClosedShadowRoot?.activeElement) el = el.openOrClosedShadowRoot.activeElement;
    return el;
  }

  function focusFrom(el, x, y) {
    let e = el;
    while (e && (e.focus?.({ preventScroll: true }), active() !== e)) e = e.parentElement ?? e.getRootNode().host;
    if (!e) return active()?.blur?.();
    if (isText(e)) {
      try { e.setSelectionRange(e.value.length, e.value.length); } catch {} // not for number/email
    } else if (e.isContentEditable) {
      const p = document.caretPositionFromPoint(x, y);
      if (p && e.contains(p.offsetNode)) getSelection().collapse(p.offsetNode, p.offset);
    }
  }

  async function click(msg, { button = 0, count = 1 } = {}) {
    const t = await aim(msg, { press: true });
    if (t.frame) return t;
    let { el } = t;
    const { x, y } = t;
    const m = mods(msg.modifiers);
    const init = { button, ...m };
    moveTo(el, x, y, m);
    const what = short(`${el.localName} ${JSON.stringify((squash(el.innerText ?? el.textContent) || nameOf(el, "")).slice(0, 80))}`);
    for (let detail = 1; detail <= count; detail++) {
      const down = { ...init, detail, buttons: button === 2 ? 2 : 1 };
      fire(el, "pointerdown", x, y, down);
      if (fire(el, "mousedown", x, y, down)) focusFrom(el, x, y);
      if (!el.isConnected) el = deepest(x, y) ?? document.body; // the page re-rendered
      fire(el, "pointerup", x, y, { ...init, detail });
      fire(el, "mouseup", x, y, { ...init, detail });
      if (!el.isConnected) el = deepest(x, y) ?? document.body;
      fire(el, button === 2 ? "contextmenu" : "click", x, y, { ...init, detail });
    }
    if (count === 2) fire(el, "dblclick", x, y, { ...init, detail: 2 });
    if (count === 3) isText(active()) ? active().select() : getSelection().selectAllChildren(el);
    return `Clicked ${what}`;
  }

  // ponytail: mouse events only; HTML5 draggable elements would also need dragstart/dragover/drop
  async function drag(msg) {
    const from = target({ coordinate: msg.start_coordinate });
    if (msg.coordinate?.length !== 2) throw new Error("left_click_drag needs start_coordinate and coordinate.");
    if (from.frame) {
      const [dx, dy] = msg.start_coordinate.map((v, i) => v - from.patch.coordinate[i]);
      return { frame: from.frame, patch: { start_coordinate: from.patch.coordinate, coordinate: [msg.coordinate[0] - dx, msg.coordinate[1] - dy] } };
    }
    const [x1, y1] = msg.coordinate;
    await point(from.x, from.y, { press: true });
    moveTo(from.el, from.x, from.y);
    for (const t of ["pointerdown", "mousedown"]) fire(from.el, t, from.x, from.y, { buttons: 1, detail: 1 });
    for (let i = 1; i <= 10; i++) {
      const [x, y] = [from.x + ((x1 - from.x) * i) / 10, from.y + ((y1 - from.y) * i) / 10];
      moveTo(deepest(x, y) ?? from.el, x, y, { buttons: 1 });
      await point(x, y, { jump: true });
      await pause(16);
    }
    for (const t of ["pointerup", "mouseup"]) fire(deepest(x1, y1) ?? from.el, t, x1, y1);
    return "Dragged";
  }

  async function scroll(msg) {
    const t = await aim({ ref: msg.ref, coordinate: msg.coordinate ?? [innerWidth / 2, innerHeight / 2] });
    if (t.frame) return t;
    const px = (msg.scroll_amount ?? 3) * 100;
    const [dx, dy] = { up: [0, -px], down: [0, px], left: [-px, 0], right: [px, 0] }[msg.scroll_direction] ?? [];
    if (dx === undefined) throw new Error("scroll needs scroll_direction.");
    if (!fire(t.el, "wheel", t.x, t.y, { deltaX: dx, deltaY: dy })) return "The page handled the scroll";
    for (let el = t.el; el; el = el.parentElement ?? el.getRootNode().host) {
      const page = el === document.scrollingElement;
      const s = getComputedStyle(el);
      if (!page && !/auto|scroll/.test(dx ? s.overflowX : s.overflowY)) continue;
      const position = () => (dx ? el.scrollLeft : el.scrollTop);
      const room = dx ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
      const [min, max] = dx && s.direction === "rtl" ? [-room, 0] : [0, room];
      if (dx + dy < 0 ? position() <= min + 1 : position() >= max - 1) continue; // at the end: try the outer one
      const goal = Math.min(max, Math.max(min, position() + dx + dy));
      await glide((behavior) => el.scrollTo({ [dx ? "left" : "top"]: goal, behavior }), el);
      return `Scrolled ${page ? "the page" : el.localName} to ${Math.round(position())} of ${room}`;
    }
    return "Nothing to scroll in that direction";
  }

  // ---------- fields only the user fills: passwords, one-time codes, payment cards ----------

  const wasPassword = new WeakSet(); // "show password" buttons turn them into text fields
  new MutationObserver((list) => list.forEach((m) => m.oldValue?.toLowerCase() === "password" && wasPassword.add(m.target)))
    .observe(document, { subtree: true, attributes: true, attributeFilter: ["type"], attributeOldValue: true });

  // ponytail: guesses by name when the page does not mark the field; a wrong guess means the user types it
  const SECRET = /passw|passcode|pwd|парол|cvv|cvc|card.?num|cc.?num|(card|cc).?exp|security.?code|номер.{0,8}карт/i;
  const isSecret = (el) =>
    (isText(el) || el?.localName === "select") &&
    (el.type === "password" || wasPassword.has(el) || /\bcc-|password|one-time-code/i.test(el.getAttribute("autocomplete")) || SECRET.test(`${el.name} ${el.id} ${nameOf(el, "textbox")}`));
  const guard = (el) => {
    if (isSecret(el)) throw new Error("This field is for a password, a one-time code or a payment card. Foxmate never fills these: ask the user to do it.");
  };

  // ---------- keyboard ----------

  const KEYS = Object.fromEntries(
    Object.entries({
      Enter: 13, Escape: 27, Backspace: 8, Tab: 9, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
      Home: 36, End: 35, PageUp: 33, PageDown: 34, Insert: 45,
      ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, 112 + i])),
    }).map(([key, keyCode]) => [key.toLowerCase(), { key, code: key, keyCode }]),
  );
  Object.assign(KEYS, { return: KEYS.enter, esc: KEYS.escape, del: KEYS.delete, space: { key: " ", code: "Space", keyCode: 32 } });
  for (const d of ["Up", "Down", "Left", "Right"]) KEYS[d.toLowerCase()] = KEYS[`arrow${d.toLowerCase()}`];

  const keyInfo = (k) =>
    KEYS[k.toLowerCase()] ?? {
      key: k,
      code: /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : /^\d$/.test(k) ? `Digit${k}` : k === " " ? "Space" : "",
      keyCode: /^[a-z\d ]$/i.test(k) ? k.toUpperCase().charCodeAt(0) : 0,
    };

  const edit = (cmd, value) => (guard(active()), document.execCommand(cmd, false, value));
  const changed = (el) => ["input", "change"].forEach((t) => el.dispatchEvent(new Event(t, { bubbles: true, composed: true })));

  function focusNext(back) {
    const list = [];
    const collect = (n) => {
      if (n.nodeType === Node.ELEMENT_NODE) {
        if (n.localName !== "slot" && !n.checkVisibility({ visibilityProperty: true })) return;
        if (n.tabIndex >= 0 && !n.disabled) list.push(n);
      }
      for (const k of kids(n)) collect(k);
    };
    collect(document.body);
    const i = list.indexOf(active());
    const next = list[(i < 0 ? (back ? -1 : 0) : i + (back ? -1 : 1) + list.length) % list.length] ?? list.at(-1);
    next?.focus();
    if (isText(next)) next.select();
  }

  /** Synthetic key events have no default action in the browser, so it is done here. */
  function keyDefault(el, key, m) {
    const text = isText(el);
    const rich = el.isContentEditable;
    if (m.ctrlKey || m.metaKey) {
      if (key.toLowerCase() === "a") return text ? el.select() : edit("selectAll");
      const cmd = { z: "undo", y: "redo" }[key.toLowerCase()];
      return cmd && edit(cmd);
    }
    if (m.altKey) return;
    if (key === "Tab") return focusNext(m.shiftKey);
    if (key === "Enter") {
      if (rich) return edit(m.shiftKey ? "insertLineBreak" : "insertParagraph");
      if (el.localName === "textarea") return edit("insertText", "\n");
      if (text && el.form) {
        changed(el);
        const submit = [...el.form.elements].find((e) => e.type === "submit" || e.type === "image");
        return submit ? submit.click() : el.form.requestSubmit();
      }
      if (/^(a|button|summary)$/.test(el.localName) || el.type === "submit") el.click();
      return;
    }
    if (text || rich) {
      if (key.length === 1) return edit("insertText", key);
      if (key === "Backspace") return edit("delete");
      if (key === "Delete") return edit("forwardDelete");
      const [dir, by] = { ArrowLeft: ["backward", "character"], ArrowRight: ["forward", "character"], ArrowUp: ["backward", "line"], ArrowDown: ["forward", "line"], Home: ["backward", "lineboundary"], End: ["forward", "lineboundary"] }[key] ?? [];
      if (!dir) return;
      if (rich) return getSelection().modify(m.shiftKey ? "extend" : "move", dir, by);
      if (by === "line" || el.selectionStart === null) return;
      const fwd = dir === "forward";
      const pos = by === "character" ? Math.max(0, (fwd ? el.selectionEnd : el.selectionStart) + (fwd ? 1 : -1)) : fwd ? el.value.length : 0;
      return m.shiftKey ? el.setSelectionRange(fwd ? el.selectionStart : pos, fwd ? pos : el.selectionEnd) : el.setSelectionRange(pos, pos);
    }
    if (el.localName === "select" && /^Arrow(Up|Down)$/.test(key)) {
      guard(el);
      const i = el.selectedIndex + (key === "ArrowDown" ? 1 : -1);
      if (i >= 0 && i < el.length) (el.selectedIndex = i), changed(el);
      return;
    }
    if (key === " " && /^(button|summary|input)$/.test(el.localName)) return el.click();
    const page = innerHeight * 0.9;
    const end = document.scrollingElement?.scrollHeight ?? 0;
    const dy = { ArrowUp: -40, ArrowDown: 40, PageUp: -page, PageDown: page, " ": m.shiftKey ? -page : page, Home: -end, End: end }[key];
    if (!dy) return;
    const top = Math.max(0, scrollY + dy);
    return glide((behavior) => window.scrollTo({ top, behavior }), document.documentElement);
  }

  /** Returns a promise when the key scrolls the page, to be awaited before the next key. */
  function press(combo) {
    const parts = combo === "+" ? ["+"] : combo.split(/\+(?!$)/);
    const m = mods(parts.slice(0, -1).join("+"));
    const { key, code, keyCode } = keyInfo(parts.at(-1));
    const el = active() ?? document.body;
    if (!/^(Tab|Enter|Escape|Arrow|Home|End|Page|F\d)/.test(key)) guard(el); // moving around and submitting is fine
    const send = (type, extra) => el.dispatchEvent(new KeyboardEvent(type, { key, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true, view: window, ...m, ...extra }));
    let go = send("keydown");
    const char = key === "Enter" ? 13 : key.length === 1 ? key.charCodeAt(0) : 0;
    if (go && char && !m.ctrlKey && !m.metaKey) go = send("keypress", { charCode: char, keyCode: char, which: char });
    const scrolled = go && keyDefault(active() ?? el, key, m);
    send("keyup");
    return scrolled;
  }

  /** Keys go to the focused iframe, if there is one. */
  const focusedFrame = () => {
    const el = active();
    return el?.localName === "iframe" ? { frame: browser.runtime.getFrameId(el), patch: {} } : null;
  };

  function type({ text }) {
    if (typeof text !== "string") throw new Error("type needs text.");
    const inFrame = focusedFrame();
    if (inFrame) return inFrame;
    const el = active();
    if (!isText(el) && !el?.isContentEditable) throw new Error("No text field is focused. Click one first.");
    text.split(/\r?\n/).forEach((line, i) => {
      if (i) press("Enter");
      if (line.length > 300) edit("insertText", line); // a paste: key events per character would be slow
      else for (const ch of line) press(ch);
    });
    return `Typed ${text.length} characters`;
  }

  // ---------- forms ----------

  async function formInput({ ref, value }) {
    let el = byId(ref);
    if (el.localName === "label" && el.control) el = el.control;
    if (el.disabled) throw new Error(`${ref} is disabled.`);
    guard(el);
    await reveal(el);
    await point(...center(el), { press: true });
    if (el.localName === "select") {
      const want = String(value);
      const opt = [...el.options].find((o) => o.value === want) ?? [...el.options].find((o) => squash(o.text) === squash(want));
      if (!opt) throw new Error(`No option ${JSON.stringify(want)}. Options: ${[...el.options].map((o) => squash(o.text)).join(" | ").slice(0, 1000)}`);
      el.multiple ? (opt.selected = true) : (el.value = opt.value), (opt.selected = true);
      changed(el);
      return `Selected ${JSON.stringify(squash(opt.text))}`;
    }
    if (el.type === "checkbox" || el.type === "radio") {
      if (el.checked !== (value === true || value === "true")) el.click();
      return el.checked ? "Checked" : "Unchecked";
    }
    if (el.type === "file") throw new Error("Use file_upload for file inputs.");
    el.focus();
    if (el.isContentEditable) {
      edit("selectAll");
      edit("insertText", String(value));
      return "Set";
    }
    if (!("value" in el)) throw new Error(`${ref} is a ${el.localName}, not a form field.`);
    el.value = String(value);
    changed(el);
    if (el.value === "" && String(value) !== "") throw new Error(`The field rejected ${JSON.stringify(value)} (type=${el.type}).`);
    return `Set to ${JSON.stringify(short(el.value))}`;
  }

  function fileUpload({ ref, files }) {
    const el = byId(ref);
    if (el.type !== "file") throw new Error(`${ref} is not a file input.`);
    if (files.length > 1 && !el.multiple) throw new Error("This input takes one file.");
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(new File([Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))], f.name, { type: f.type }));
    el.files = dt.files;
    changed(el);
    return `Attached ${files.map((f) => f.name).join(", ")}`;
  }

  // ---------- page JavaScript and console ----------

  const show = (v) => {
    v = v?.wrappedJSObject ?? v;
    if (typeof v === "string") return v;
    try {
      if (v instanceof window.wrappedJSObject.Error || v instanceof Error) return `${v.name}: ${v.message}`;
      if (typeof v?.nodeType === "number") return v.outerHTML ?? v.nodeName;
      return (typeof v === "object" && JSON.stringify(v)) || String(v);
    } catch {
      return Object.prototype.toString.call(v);
    }
  };

  async function runJs({ text }) {
    const parses = (src) => { try { eval(`if (0) { ${src}\n}`); return true; } catch { return false; } }; // never runs src
    const expr = `(async () => (${text}\n))()`;
    const code = parses(text) ? text : parses(expr) ? expr : `(async () => { ${text}\n})()`;
    try {
      let allowed = true;
      try { window.eval("1"); } catch { allowed = false; } // the page's CSP
      return show(await (allowed ? window.eval(code) : (0, eval)(code)));
    } catch (e) {
      throw new Error(show(e));
    }
  }

  const logs = [];
  const log = (level, args) => {
    logs.push(short(`[${level}] ${args.map(show).join(" ")}`, 2000));
    if (logs.length > 1000) logs.shift();
  };
  if (FRAME === 0) {
    const pageConsole = window.wrappedJSObject.console;
    for (const level of ["log", "info", "warn", "error", "debug"]) {
      const original = pageConsole[level];
      exportFunction((...args) => {
        log(level, args);
        try {
          original.apply(pageConsole, cloneInto(args, window, { wrapReflectors: true, cloneFunctions: true }));
        } catch {} // the previous hook dies when the extension is reloaded
      }, pageConsole, { defineAs: level });
    }
    window.addEventListener("error", (e) => e.message && log("error", [`Uncaught ${e.message} (${e.filename}:${e.lineno})`]));
    window.addEventListener("unhandledrejection", (e) => log("error", ["Unhandled rejection:", e.reason]));
  }

  // ---------- commands ----------

  const commands = {
    viewport: () => ({ w: innerWidth, h: innerHeight, x: scrollX, y: scrollY }),
    read_page: readPage,
    text: () => (document.querySelector("main, [role=main]") ?? (document.querySelectorAll("article").length === 1 ? document.querySelector("article") : document.body))?.innerText ?? "",
    js: runJs,
    console: () => logs,
    form_input: formInput,
    file_upload: fileUpload,
    left_click: (m) => click(m),
    right_click: (m) => click(m, { button: 2 }),
    double_click: (m) => click(m, { count: 2 }),
    triple_click: (m) => click(m, { count: 3 }),
    left_click_drag: drag,
    cursor: ({ x, y, opts }) => overlay.move(x - window.mozInnerScreenX, y - window.mozInnerScreenY, opts),
    settle: () => glide(() => {}, document.documentElement),
    icon: ({ href }) => {
      const link = document.createElement("link");
      link.rel = "icon";
      link.href = href;
      document.head?.append(link);
      setTimeout(() => link.remove(), 2000); // Firefox has read it by then and keeps the icon
    },
    busy: () => {},
    hover: async (m) => {
      const t = await aim(m);
      if (t.frame) return t;
      moveTo(t.el, t.x, t.y);
      return "Hovering";
    },
    scroll,
    scroll_to: async ({ ref }) => {
      await reveal(byId(ref), true);
      return "Scrolled into view";
    },
    type,
    key: async ({ text, repeat = 1 }) => {
      if (!text) throw new Error("key needs text.");
      const inFrame = focusedFrame();
      if (inFrame) return inFrame;
      for (let i = 0; i < Math.min(repeat, 100); i++) for (const combo of text.trim().split(/\s+/)) await press(combo);
      return `Pressed ${text}`;
    },
  };

  browser.runtime.onMessage.addListener(async (msg) => {
    if (!Object.hasOwn(commands, msg.cmd)) throw new Error(`Unknown action ${msg.cmd}`);
    // Permission is given per site, and the page may have changed since it was checked.
    if (!FRAME && typeof msg.site === "string" && msg.site !== (location.protocol === "file:" ? "file://" : location.hostname.replace(/^www\./, "")))
      throw new Error("The tab went to another site meanwhile. Try again.");
    if (msg.cmd === "viewport") overlay.hide(); // a screenshot follows
    else if (msg.cmd !== "icon") overlay.show();
    try {
      return await commands[msg.cmd](msg);
    } finally {
      if (document.hidden && FILLS.has(msg.cmd)) filled = nextFrame();
    }
  });
}
