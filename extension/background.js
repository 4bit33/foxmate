"use strict";
const text = browser.i18n.getMessage;
const HUB = "http://127.0.0.1:47813"; // same port as server.mjs
const ASK_TIMEOUT = 280_000; // a little under the server's limit for calls that wait for the user
const ONCE = 30 * 60_000; // "this time" ends after this long without use
const FRESH = 30_000; // a call older than this is refused
const JOURNAL = 300; // actions kept for the user
const IDLE = 10_000; // the orange dot goes away after this long without actions
const PAUSE = 120_000; // work that resumes after this long is announced again
const MAX_SIDE = 1568; // larger screenshots get downscaled on Claude's side, which would shift coordinates
const MAX_PIXELS = 1_150_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- connection ----------

let paused = false;
let connected = false;
let abort = null;
const inflight = new Set(); // ids of running calls

function badge(on = connected) {
  connected = on;
  const noKey = !key || wrongKey;
  browser.browserAction.setBadgeText({ text: paused ? "OFF" : noKey ? "KEY" : on ? "ON" : "" });
  browser.browserAction.setBadgeBackgroundColor({ color: paused ? "#888" : noKey ? "#b8553a" : "#2a8a3e" });
  browser.browserAction.setTitle({
    title: `Foxmate: ${text(paused ? "off" : noKey ? "needKey" : on ? "connected" : "waiting")}`,
  });
}

const post = (path, body) =>
  fetch(HUB + path, { method: "POST", headers: { "x-foxmate": "1" }, body, signal: path === "/events" ? abort.signal : undefined });

async function listen() {
  abort = new AbortController();
  const res = await post("/events");
  if (!res.ok) return;
  badge(true);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const lines = (buf + value).split("\n");
    buf = lines.pop();
    for (const line of lines) if (line) handle(JSON.parse(line));
  }
}

// ---------- key: only programs that have it can give orders (see server.mjs) ----------

let key = null;
let wrongKey = false; // the last call was made with another key
const seen = new Map(); // iv of a call -> when it came

const bytes = (s) => new TextEncoder().encode(s);
const importKey = (text) => crypto.subtle.importKey("raw", Uint8Array.fromBase64(text.trim(), { alphabet: "base64url" }), "AES-GCM", false, ["encrypt", "decrypt"]);

async function seal(value, bind) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: bytes(bind) }, key, bytes(JSON.stringify(value))));
  const out = new Uint8Array(12 + body.length);
  out.set(iv);
  out.set(body, 12);
  return out.toBase64();
}

async function openCall(data) {
  const all = Uint8Array.fromBase64(data);
  const iv = all.slice(0, 12);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: bytes("call") }, key, all.slice(12));
  return { ...JSON.parse(new TextDecoder().decode(plain)), iv: iv.toBase64() };
}

/** A recorded call must not work a second time. */
function fresh({ iv, at }) {
  const now = Date.now();
  for (const [old, came] of seen) if (now - came > 2 * FRESH) seen.delete(old);
  if (seen.has(iv) || !(Math.abs(now - at) < FRESH)) return false;
  return !!seen.set(iv, now);
}

// ---------- calls ----------

async function handle({ id, data }) {
  const answer = (msg) => post("/result", JSON.stringify({ id, ...msg })).catch(() => {});
  const call = await openCall(data).catch(() => null);
  wrongKey = !!key && !call;
  badge();
  if (!call) return answer({ error: "key" });
  if (!fresh(call)) return answer({ error: "late" });

  const { tool, args } = call;
  const before = state.get(args.tabId)?.site;
  let reply;
  inflight.add(id);
  try {
    if (paused) throw new Error("The user turned Foxmate off.");
    if (!Object.hasOwn(tools, tool)) throw new Error(`The extension does not know the tool ${tool}. Update it.`);
    reply = { result: (await tools[tool](args)) ?? "OK" };
  } catch (e) {
    reply = { error: String(e?.message ?? e) };
  }
  inflight.delete(id);
  note(tool, args, reply, before);
  await answer({ data: await seal(reply, call.iv) });
}

// ---------- journal: what Claude did, for the user ----------

let journal = []; // { at, site, what, detail, failed }, the newest last

// Never what was typed into a field, only how much.
const DETAIL = {
  navigate: (a) => String(a.url).split(/[?#]/)[0],
  tabs_find: (a) => a.query,
  find: (a) => a.query,
  javascript_tool: (a) => a.text,
  file_upload: (a) => a.files?.map((f) => f.name).join(", "),
  key: (a) => a.text,
  type: (a) => a.text?.length,
  ...Object.fromEntries(["left_click", "right_click", "double_click", "triple_click"].map((k) => [k, (a, said) => said.replace("Clicked ", "")])),
};

// The wording of an error is for Claude, so the user only sees what failed.
function note(tool, args, { result = "", error }, before) {
  const what = tool === "computer" ? args.action : tool;
  journal.push({
    at: Date.now(),
    site: state.get(args.tabId)?.site ?? before ?? "",
    what: String(what).slice(0, 50),
    detail: String(DETAIL[what]?.(args, result) ?? "").slice(0, 300),
    failed: !!error,
  });
  journal = journal.slice(-JOURNAL);
  browser.storage.local.set({ journal });
}

function setPaused(value) {
  paused = value;
  browser.storage.local.set({ paused });
  badge(false);
  if (paused) abort?.abort();
}
browser.runtime.onMessage.addListener((msg, { tab, url }) => {
  // Decisions count only when they come from the extension's own pages.
  if (url?.startsWith(browser.runtime.getURL("ask.html"))) return void answers.get(tab.windowId)?.(msg.answer);
  if (url === browser.runtime.getURL("popup.html")) return menu(msg);
  // From content.js: the stop button, and an iframe that needs the top frame to draw the cursor or finish scrolling.
  if (msg.stop) setPaused(true);
  if (msg.cursor) return send(tab.id, { cmd: "cursor", ...msg.cursor }, 0);
  if (msg.settle) return send(tab.id, { cmd: "settle" }, 0);
});

async function menu({ ui, value }) {
  let badKey = false;
  if (ui === "paused") setPaused(value);
  if (ui === "askNew") askNew = value;
  if (ui === "allowJs") allowJs = value;
  if (ui === "forget") {
    delete sites[value];
    once.delete(value);
  }
  if (ui === "clearJournal") browser.storage.local.set({ journal: (journal = []) });
  if (ui === "key")
    try {
      key = await importKey(value);
      wrongKey = false;
      browser.storage.local.set({ key: value.trim() });
      badge();
    } catch {
      badKey = true;
    }
  if (ui !== "get") saveSettings();
  const now = [...once].filter(([, used]) => Date.now() - used < ONCE).map(([site]) => [site, "once"]);
  return { paused, connected, askNew, allowJs, sites: { ...Object.fromEntries(now), ...sites }, journal, badKey, pairing: !key ? "none" : wrongKey ? "wrong" : "ok" };
}

(async () => {
  const saved = await browser.storage.local.get();
  ({ paused = false, askNew = true, allowJs = false, sites = {}, journal = [] } = saved);
  if (saved.key) key = await importKey(saved.key).catch(() => null);
  for (;;) {
    if (!paused) await listen().catch(() => {});
    badge(false);
    await sleep(1000);
  }
})();

// ---------- which sites Claude may use: the user decides, and this is the access boundary ----------

let askNew = true; // false: the user allowed all sites except the refused ones
let allowJs = false; // javascript_tool can do anything on a page, so the user turns it on
let sites = {}; // site -> "allow" | "deny"
const once = new Map(); // site -> time of last use
const asking = new Map(); // site -> promise of the answer
const answers = new Map(); // id of the question's window -> resolve

const saveSettings = () => browser.storage.local.set({ askNew, allowJs, sites });

/** The unit of permission. "" for an empty tab. mail.google.com and google.com are different sites on purpose. */
function siteOf(url) {
  if (url === "about:blank") return "";
  const { protocol, hostname } = new URL(url);
  if (protocol === "http:" || protocol === "https:") return hostname.replace(/^www\./, "");
  if (protocol === "file:") return "file://";
  throw new Error("This is an internal Firefox page. Claude has no access to it.");
}

function allowed(site) {
  if (site === "" || sites[site] === "allow") return true;
  if (sites[site] === "deny") return false;
  if (!askNew) return true;
  if (Date.now() - once.get(site) < ONCE) return !!once.set(site, Date.now());
  return false;
}

function ask(site) {
  if (!asking.has(site))
    asking.set(
      site,
      (async () => {
        const [width, height] = [460, 270];
        const near = await browser.windows.getLastFocused().catch(() => null);
        const place = near && near.state !== "minimized" ? { left: near.left + Math.round((near.width - width) / 2), top: near.top + 120 } : {};
        const { id } = await browser.windows.create({ type: "popup", url: `ask.html?${encodeURIComponent(site)}`, width, height, ...place });
        const answer = await new Promise((resolve) => {
          answers.set(id, resolve);
          setTimeout(resolve, ASK_TIMEOUT, "timeout");
          browser.windows.update(id, { drawAttention: true }).catch(() => {});
        });
        answers.delete(id);
        browser.windows.remove(id).catch(() => {});
        return answer;
      })().finally(() => asking.delete(site)),
    );
  return asking.get(site);
}
browser.windows.onRemoved.addListener((id) => answers.get(id)?.("closed"));

/** Returns when Claude may use the site; asks the user if there is no decision yet. */
async function permit(site) {
  if (allowed(site)) return;
  const refused = new Error(`The user did not allow Claude on ${site}. Do not look for another way in; ask the user. They can change the decision with the extension's toolbar button.`);
  if (sites[site] === "deny") throw refused;
  for (const id of inflight) post("/result", JSON.stringify({ id, waiting: true })).catch(() => {});
  const answer = await ask(site);
  if (answer === "always") sites[site] = "allow";
  else if (answer === "all") askNew = false;
  else if (answer === "never") sites[site] = "deny";
  else if (answer === "once") once.set(site, Date.now());
  else if (answer === "timeout") throw new Error(`Firefox asked the user whether Claude may use ${site}, and there was no answer. Tell the user about it before trying again.`);
  saveSettings();
  if (!allowed(site)) throw refused;
}

// ---------- tabs ----------

// tabId -> { mine: opened by Claude, net, scale, used, site, icon, dotted, idle }, only for tabs Claude has used
const state = new Map();

function track(tabId, mine) {
  if (!state.has(tabId)) state.set(tabId, { mine, net: [], scale: 1, used: Date.now() });
  return state.get(tabId);
}

/** State of a tab to be watched. The user's own tabs are left alone some time after the work ends. */
function watched(tabId) {
  const st = state.get(tabId);
  if (st && !st.mine && Date.now() - st.used > 10 * 60_000) state.delete(tabId);
  return state.get(tabId);
}

/** Every tool that touches a page starts here. */
async function useTab(tabId) {
  const tab = await browser.tabs.get(tabId);
  if (tab.incognito) throw new Error("Private windows are off limits.");
  const site = siteOf(tab.url);
  await permit(site);
  if (siteOf((await browser.tabs.get(tabId)).url) !== site) return useTab(tabId); // it moved on while the user was deciding
  const st = track(tabId, false);
  st.used = Date.now();
  st.site = site;
  await announce(tab);
  mark(tabId).catch(() => {});
  return tab;
}

/** When work begins: show the tab and flash the taskbar button, unless the user is in Firefox right now. */
let lastWork = 0;
async function announce(tab) {
  const begins = Date.now() - lastWork > PAUSE;
  lastWork = Date.now();
  if (!begins || (await browser.windows.get(tab.windowId)).focused) return;
  await browser.tabs.update(tab.id, { active: true });
  await browser.windows.update(tab.windowId, { drawAttention: true });
}

/** Sites without permission show only their name. */
function describe(t) {
  let site = "internal page";
  try {
    site = siteOf(t.url);
    if (allowed(site)) return { tabId: t.id, title: t.title, url: t.url, active: t.active, openedBy: state.get(t.id)?.mine ? "Claude" : "user" };
  } catch {}
  return { tabId: t.id, site, note: "No permission yet. Using the tab will ask the user." };
}

async function createTab() {
  const tab = await browser.tabs.create({ active: false, url: "about:blank" });
  track(tab.id, true);
  await announce(tab);
  return describe(await browser.tabs.get(tab.id));
}

browser.tabs.onRemoved.addListener((id) => state.delete(id));
// A tab that opens right after Claude's action in another tab is the result of that action.
browser.tabs.onCreated.addListener((tab) => {
  if (Date.now() - state.get(tab.openerTabId)?.used < 3000) track(tab.id, true);
});

// ---------- orange dot on the tab's icon ----------

async function withDot(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const c = canvas.getContext("2d");
  c.drawImage(img, 0, 0, 32, 32);
  c.beginPath();
  c.arc(22, 22, 9, 0, 7);
  c.fillStyle = "#e8602c";
  c.strokeStyle = "#fff";
  c.lineWidth = 2;
  c.fill();
  c.stroke();
  return canvas.toDataURL();
}

// ponytail: a tab without an icon, or a page whose CSP forbids data: images, gets no dot
async function mark(tabId) {
  const st = state.get(tabId);
  clearTimeout(st.idle);
  st.idle = setTimeout(unmark, IDLE, tabId);
  const { favIconUrl: icon } = await browser.tabs.get(tabId);
  if (!icon || icon === st.dotted || st.marks >= 5) return; // some pages keep changing their icon: do not fight
  st.marks = (st.marks ?? 0) + 1;
  st.icon = icon;
  st.dotted = await withDot(icon);
  await send(tabId, { cmd: "icon", href: st.dotted });
  await sleep(500);
  if (st.idle) await mark(tabId); // a page may repeat its own icon at the same moment (Wikipedia after "back"), and Firefox takes that one
}

async function unmark(tabId) {
  const st = state.get(tabId);
  if (!st?.icon) return;
  const { icon } = st;
  st.idle = st.icon = st.marks = null;
  await send(tabId, { cmd: "icon", href: icon }).catch(() => {});
}

browser.tabs.onUpdated.addListener((id, change) => {
  if (change.favIconUrl && state.get(id)?.idle) mark(id).catch(() => {});
});

const noteRequest = (d, status) => {
  const net = watched(d.tabId)?.net;
  if (!net) return;
  net.push(`${d.method} ${status} ${d.type} ${d.url.slice(0, 500)}`);
  if (net.length > 1000) net.shift();
};
// Without a listener for an early stage Firefox reports documents with tabId -1 in onCompleted.
browser.webRequest.onSendHeaders.addListener(() => {}, { urls: ["<all_urls>"] });
browser.webRequest.onCompleted.addListener((d) => noteRequest(d, d.statusCode), { urls: ["<all_urls>"] });
browser.webRequest.onErrorOccurred.addListener((d) => noteRequest(d, d.error), { urls: ["<all_urls>"] });

// Hook the console as early as possible in tabs Claude uses.
browser.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  if (frameId !== 0 || !watched(tabId)) return;
  state.get(tabId).marks = 0;
  inject(tabId, 0).catch(() => {});
});

/** Resolves when the tab finishes a load that starts after this call, or after ms. */
function nextLoad(tabId, ms) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(on);
      resolve();
    };
    const on = (id, change) => id === tabId && change.status === "complete" && done();
    const timer = setTimeout(done, ms);
    browser.tabs.onUpdated.addListener(on);
  });
}

/** After an action: give the page a moment, and wait if it started to navigate. */
async function settle(tabId) {
  await sleep(150);
  const loaded = nextLoad(tabId, 10_000);
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (tab?.status === "loading") await loaded;
}

// ---------- talking to pages ----------

const inject = (tabId, frameId) =>
  browser.tabs.executeScript(tabId, { file: "/content.js", frameId, runAt: "document_start", matchAboutBlank: true });

/**
 * inject() after a page starts can be too late for its first console messages. A registered script is not,
 * so navigate registers it, for that site and only while the page loads. null: file: and IPv6 have no pattern.
 */
async function injectEarly(url) {
  try {
    return await browser.contentScripts.register({ matches: [`*://${new URL(url).hostname}/*`], js: [{ file: "/content.js" }], runAt: "document_start" });
  } catch {
    return null;
  }
}

const frameOf = (ref) => Number(/^ref_(\d+)_\d+$/.exec(ref ?? "")?.[1] ?? 0);

async function send(tabId, msg, frameId = frameOf(msg.ref ?? msg.ref_id)) {
  try {
    await inject(tabId, frameId);
  } catch (e) {
    throw new Error(`Cannot access this page (${e.message}). Firefox blocks extensions on about: pages, addons.mozilla.org, PDFs and error pages.`);
  }
  const r = await browser.tabs.sendMessage(tabId, { ...msg, site: state.get(tabId)?.site }, { frameId });
  // The target is inside an iframe: repeat there, with coordinates relative to it.
  return r?.frame ? send(tabId, { ...msg, ...r.patch }, r.frame) : r;
}

/** Tree lines of a frame with child frames spliced in. */
async function lines(tabId, msg, frameId) {
  const out = [];
  for (const item of await send(tabId, msg, frameId)) {
    if (typeof item === "string") out.push(item);
    else {
      const child = await lines(tabId, { ...msg, ref_id: undefined, depth: item.depthLeft }, item.frame).catch(() => []);
      out.push(...child.map((l) => item.indent + l));
    }
  }
  return out;
}

function cut(text, max = 50_000) {
  if (text.length <= max) return text;
  const end = text.lastIndexOf("\n", max);
  return `${text.slice(0, end > 0 ? end : max)}\n[truncated: ${text.length} characters in total; raise max_chars or narrow the request]`;
}

async function capture(tab, region) {
  const st = state.get(tab.id);
  const view = await send(tab.id, { cmd: "viewport" }).catch(() => ({ w: tab.width, h: tab.height, x: 0, y: 0 }));
  let rect;
  let { w, h } = view;
  if (region) {
    const [x0, y0, x1, y1] = region.map((v) => v / st.scale);
    if (!(x1 > x0 && y1 > y0)) throw new Error("region must be [x0, y0, x1, y1] with x1 > x0 and y1 > y0");
    [w, h] = [x1 - x0, y1 - y0];
    rect = { x: x0 + view.x, y: y0 + view.y, width: w, height: h };
  }
  const fit = Math.min(MAX_SIDE / Math.max(w, h), Math.sqrt(MAX_PIXELS / (w * h)), region ? 3 : 1);
  const url = await browser.tabs.captureTab(tab.id, { format: "jpeg", quality: 85, scale: fit, rect }).finally(() => send(tab.id, { cmd: "busy" }).catch(() => {}));
  if (siteOf((await browser.tabs.get(tab.id)).url) !== st.site) throw new Error("The tab went to another site meanwhile. Try again.");
  const bmp = await createImageBitmap(await (await fetch(url)).blob());
  if (!region) st.scale = bmp.width / w; // measured, not assumed: page zoom changes it
  return { image: url.slice(url.indexOf(",") + 1), text: `${bmp.width}x${bmp.height} ${region ? "close-up; coordinates still refer to the last screenshot" : "screenshot"} of ${tab.url}` };
}

// ---------- tools ----------

const tools = {
  async tabs_context_mcp({ createIfEmpty }) {
    const tabs = await Promise.all([...state.keys()].map((id) => browser.tabs.get(id).catch(() => null)));
    if (!tabs.length && createIfEmpty) return [await createTab()];
    return tabs.length ? tabs.filter(Boolean).map(describe) : "Claude is not using any tabs. Look for the user's tab with tabs_find, or open one with tabs_create_mcp.";
  },

  async tabs_find({ query }) {
    if (query.trim().length < 3) throw new Error("Give at least 3 characters of the site or title.");
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const found = [];
    for (const t of await browser.tabs.query({ url: ["http://*/*", "https://*/*"] })) {
      const site = siteOf(t.url);
      const text = `${site} ${t.title}`.toLowerCase();
      if (!t.incognito && sites[site] !== "deny" && words.every((w) => text.includes(w))) found.push(t);
    }
    if (!found.length) return "No open tab matches.";
    found.sort((a, b) => b.lastAccessed - a.lastAccessed);
    return found.slice(0, 10).map((t) => ({ tabId: t.id, site: siteOf(t.url), title: t.title, active: t.active }));
  },

  tabs_create_mcp: createTab,

  async tabs_close_mcp({ tabId }) {
    if (!state.get(tabId)?.mine) await useTab(tabId);
    await browser.tabs.remove(tabId);
  },

  async navigate({ tabId, url }) {
    const history = { back: "goBack", forward: "goForward" }[url];
    if (!history && !/^([a-z][a-z0-9+.-]*:\/\/|about:)/i.test(url)) url = (/^(localhost|127\.|\[::1\])/i.test(url) ? "http://" : "https://") + url;
    const mine = state.get(tabId)?.mine;
    if (!mine) {
      const tab = await useTab(tabId);
      if (!history && siteOf(url) !== siteOf(tab.url))
        throw new Error("This is the user's own tab: it stays on its site. Open other sites in a new tab (tabs_create_mcp).");
    }
    if (!history) await permit(siteOf(url));
    const early = history ? null : await injectEarly(url);
    try {
      const loaded = nextLoad(tabId, 30_000);
      await (history ? browser.tabs[history](tabId) : browser.tabs.update(tabId, { url }));
      await loaded;
    } finally {
      early?.unregister();
    }
    const tab = await browser.tabs.get(tabId);
    const site = siteOf(tab.url);
    if (!allowed(site)) return describe(tab); // a redirect to a new site is asked about on the next action
    await useTab(tabId); // marks the tab
    const page = (t) => t.url.split("#")[0];
    const twin = site && !history && (await browser.tabs.query({})).find((t) => t.id !== tabId && !t.incognito && page(t) === page(tab));
    return twin ? { ...describe(tab), note: `The same page is already open in tab ${twin.id}. Unless you need both, work there, and close this one if you opened it.` } : describe(tab);
  },

  async computer(a) {
    const tab = await useTab(a.tabId);
    if (a.action === "screenshot") return capture(tab);
    if (a.action === "zoom") {
      if (a.region?.length !== 4) throw new Error("zoom needs region");
      return capture(tab, a.region);
    }
    if (a.action === "wait") return sleep(Math.min(a.duration ?? 1, 10) * 1000);
    const { scale } = state.get(tab.id);
    const css = (p) => p?.map((v) => v / scale);
    const r = await send(tab.id, { ...a, cmd: a.action, coordinate: css(a.coordinate), start_coordinate: css(a.start_coordinate) });
    await settle(tab.id);
    return r;
  },

  async read_page({ tabId, filter, ref_id, depth = 15, max_chars }) {
    const tab = await useTab(tabId);
    const out = await lines(tabId, { cmd: "read_page", filter, ref_id, depth });
    return cut(`${tab.title}\n${tab.url}\n${out.join("\n")}`, max_chars);
  },

  async find({ tabId, query }) {
    await useTab(tabId);
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const all = (await lines(tabId, { cmd: "read_page", depth: Infinity, textRefs: true })).map((l) => l.trim());
    const hits = all.filter((l) => words.every((w) => l.toLowerCase().includes(w)));
    if (!hits.length) return "No matches.";
    return hits.slice(0, 20).join("\n") + (hits.length > 20 ? `\n[${hits.length} matches, first 20 shown]` : "");
  },

  async get_page_text({ tabId, max_chars }) {
    const tab = await useTab(tabId);
    return cut(`${tab.title}\n${tab.url}\n\n${await send(tabId, { cmd: "text" })}`, max_chars);
  },

  async javascript_tool({ tabId, text }) {
    if (!allowJs) throw new Error("The user has not allowed Claude to run code. Use the other tools. If the task is impossible without code, explain why and ask the user to turn it on in the Foxmate menu.");
    await useTab(tabId);
    const r = await send(tabId, { cmd: "js", text });
    await settle(tabId);
    return cut(r);
  },

  async read_console_messages({ tabId, pattern, onlyErrors, limit = 100 }) {
    await useTab(tabId);
    const re = new RegExp(pattern ?? "", "i");
    const logs = (await send(tabId, { cmd: "console" })).filter((l) => re.test(l) && (!onlyErrors || l.startsWith("[error]")));
    return cut(logs.slice(-limit).join("\n") || "No messages.");
  },

  async read_network_requests({ tabId, urlPattern = "", limit = 100 }) {
    await useTab(tabId);
    const net = state.get(tabId).net.filter((l) => l.includes(urlPattern));
    return cut(net.slice(-limit).join("\n") || "No requests.");
  },

  async resize_window({ tabId, width, height }) {
    const { windowId } = await useTab(tabId);
    await browser.windows.update(windowId, { width, height });
  },
};

for (const cmd of ["form_input", "file_upload"])
  tools[cmd] = async (a) => {
    await useTab(a.tabId);
    const r = await send(a.tabId, { ...a, cmd });
    await settle(a.tabId);
    return r;
  };
