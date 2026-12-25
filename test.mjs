// End-to-end check: real headless Firefox, temporary profile, the real extension and server.
// Uses copies of the extension and server on a port of its own, so it never touches your Firefox.
// node test.mjs            everything
// node test.mjs ui|sites|scroll|tools   one part; the parts can run at the same time
// node test.mjs slow       scrolling at 8 frames a second; needs a Firefox of its own, so not part of "everything"
// SHOT=file.png also saves what the user sees (ui: page with cursor, sites: window with the marked tab)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import http from "node:http";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

process.on("unhandledRejection", (e) => { console.log(`FAIL  ${e.message}`); process.exitCode = 1; }); // still clean up at the end
const HERE = import.meta.dirname;
const wants = (part) => !process.argv[2] || process.argv[2] === part;
const FIREFOX = process.env.FIREFOX ?? "C:/Program Files/Mozilla Firefox/firefox.exe";

const ICON = `<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 9 9'%3E%3Crect width='9' height='9' fill='%2300f'/%3E%3C/svg%3E">`;
const PAGE = `<!doctype html><title>Test page</title>${ICON}<style>.far{margin-top:2000px}</style>
<h1>Hello</h1><nav><a href="/two">Second page</a> <a href="/two" target="_blank">New tab</a></nav>
<form action="/sent"><label>Name <input name="n" id="n"></label><input type="password" name="p" value="s3cret">
<select name="s" aria-label="Color"><option value="r">Red<option value="g">Green</select>
<label><input type="checkbox" name="c"> Agree</label><input type="date" name="d" aria-label="Day"><button>Send it</button></form>
<textarea id="t" aria-label="Notes"></textarea><div id="rich" contenteditable aria-label="Rich"></div>
<input type="file" id="f" aria-label="Upload"><button id="b" onclick="this.textContent='Clicked '+(++window.hits)">Press me</button>
<div style="display:none">hidden text</div><details open><summary>More</summary>inside details</details><div id="host"></div>
<iframe id="i" title="Inner" width="300" height="100"></iframe><p class="far">Bottom line</p>
<script>window.hits=0;window.secret={answer:42};console.log("boot",{a:1});setTimeout(()=>{throw new Error("late boom")});
i.src="http://localhost:"+location.port+"/inner";
// the way React tracks input values
const d=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value");let tracked="";
Object.defineProperty(n,"value",{configurable:true,get(){return d.get.call(this)},set(v){tracked=v;d.set.call(this,v)}});
n.addEventListener("input",()=>{if(n.value!==tracked){tracked=n.value;window.reactSaw=n.value}});
window.keys=[];t.addEventListener("keydown",e=>keys.push(e.key+e.keyCode));
f.addEventListener("change",async()=>{window.uploaded=f.files[0].name+":"+f.files[0].type+":"+await f.files[0].text()});
host.attachShadow({mode:"closed"}).innerHTML="<button>Shadow button</button>";
</script>`;
const TALL = `<!doctype html><title>Tall</title><body style="margin:0">
<div id="box" style="height:200px;width:300px;overflow:auto"><div style="height:6000px;padding-top:3000px"><button onclick="window.deep=1">Deep in box</button></div></div>
<div id="host"></div><div style="height:3000px"></div><iframe id="i" style="display:block" width="600" height="400"></iframe><div style="height:20000px"></div>
<script>host.attachShadow({mode:"open"}).innerHTML='<div id="s" style="height:200px;width:300px;overflow:auto"><div style="height:5000px">shadow</div></div>';
i.src="http://localhost:"+location.port+"/tallinner";</script>`;
const LOGIN = `<!doctype html><title>Login</title><form><label>Email <input id="e" name="email"></label>
<input type="password" id="p" aria-label="Magic word" value="s3cret"><button type="button" onclick="p.type='text'">Reveal</button>
<input id="c" autocomplete="cc-number" aria-label="Long digits"><input id="v" name="cardCvv" aria-label="Three digits" value="739">
<select id="m" autocomplete="cc-exp-month" aria-label="Month"><option>01<option>02</select>
<label><input type="checkbox" id="r"> Remember password</label></form>`;
const site = http.createServer((req, res) => {
  res.setHeader("content-type", "text/html; charset=utf-8");
  const path = req.url.split("?")[0];
  if (path === "/own.ico") return res.setHeader("content-type", "image/x-icon").end(Buffer.from("AAABAAEAEBAAAAEAGABOAAAAFgAAAIlQTkcNChoKAAAADUlIRFIAAAAQAAAAEAgCAAAAkJFoNgAAABVJREFUeJxjYGD4TyIa1TCqYdhqAACS2/8BYeWeEQAAAABJRU5ErkJggg==", "base64")); // of several icons Firefox prefers .ico
  if (path === "/csp") res.setHeader("content-security-policy", "default-src 'none'");
  res.end({
    "/": PAGE,
    "/two": ICON + "<title>Two</title><main>Second page text</main>",
    "/shy": `<!doctype html><title>Shy</title><link rel="icon" href="/own.ico"><script>
      // for a moment puts its icon back at once, so that it reaches Firefox together with the dotted one
      const own = () => { const l = document.createElement("link"); l.rel = "icon"; l.href = "/own.ico"; return l; };
      const watch = new MutationObserver((list) => { if (list.some((m) => [...m.addedNodes].some((n) => n.href?.startsWith("data:")))) { document.head.append(own()); setTimeout(() => watch.disconnect(), 300); } });
      watch.observe(document.head, { childList: true });
      </script>`,
    "/tall": TALL,
    "/login": LOGIN,
    "/tallinner": `<title>In</title><body style="margin:0"><div style="height:1500px">top</div><button id=d onclick="window.deep=1">Deep in frame</button><div style="height:2000px"></div>`,
    "/sent": "<title>Sent</title>" + decodeURIComponent(req.url),
    "/csp": "<title>CSP</title><p id=x>strict</p>",
    "/inner": `<title>In</title><body style="margin:0"><button onclick="this.textContent='Inner done'">Inner button</button><input id=q aria-label="Inner field">`,
  }[path] ?? "");
});
await new Promise((r) => site.listen(0, r));
const base = `http://127.0.0.1:${site.address().port}`;

// ---------- Firefox, extension installed over WebDriver BiDi ----------
const TMP = await mkdtemp(join(tmpdir(), "ffbridge-"));
const profile = join(TMP, "profile");
await mkdir(profile);
const PORT = await new Promise((ok) => { const s = http.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });
if (process.argv[2] === "slow") await writeFile(join(profile, "user.js"), 'user_pref("layout.frame_rate", 8);');
await cp(join(HERE, "extension"), join(TMP, "extension"), { recursive: true });
// One language in the copy, so that the language of this Firefox does not matter.
await rm(join(TMP, "extension", "_locales", "uk"), { recursive: true });
for (const f of ["server.mjs", "extension/background.js"]) {
  const code = await readFile(join(HERE, f), "utf8");
  assert(code.includes("47813"));
  await writeFile(join(TMP, f), code.replaceAll("47813", PORT).replace("CALL_TIMEOUT = 60_000", "CALL_TIMEOUT = 5_000"));
}
const firefox = spawn(FIREFOX, ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", "0", "--remote-allow-system-access", "about:blank"], { stdio: "ignore", env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" } }); // system access: to look at tab icons and answer questions
let server, bidi;
try {
  let info;
  for (let i = 0; !info && i < 100; i++) {
    await sleep(300);
    info = await readFile(join(profile, "WebDriverBiDiServer.json"), "utf8").then(JSON.parse).catch(() => null);
  }
  assert(info, "Firefox did not start");
  const ws = new WebSocket(`ws://${info.ws_host}:${info.ws_port}/session`);
  await new Promise((ok, no) => ((ws.onopen = ok), (ws.onerror = () => no(new Error("BiDi connection failed")))));
  let n = 0;
  bidi = (method, params) =>
    new Promise((ok, no) => {
      const id = ++n;
      ws.addEventListener("message", function on({ data }) {
        const m = JSON.parse(data);
        if (m.id !== id) return;
        ws.removeEventListener("message", on);
        m.type === "error" ? no(new Error(`${method}: ${m.message}`)) : ok(m.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await bidi("session.new", { capabilities: {} });
  const install = () => bidi("webExtension.install", { extensionData: { type: "path", path: join(TMP, "extension") } });
  await install();

  // ---------- MCP client ----------
  const startServer = () => {
    const p = spawn(process.execPath, [join(TMP, "server.mjs")], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, USERPROFILE: TMP, HOME: TMP } }); // its own key file
    const waiting = new Map();
    let id = 0;
    createInterface({ input: p.stdout }).on("line", (l) => { const m = JSON.parse(l); waiting.get(m.id)(m); });
    const rpc = (method, params) => new Promise((ok) => { waiting.set(++id, ok); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
    return { p, rpc };
  };
  server = startServer();
  assert.equal((await server.rpc("initialize", { protocolVersion: "2025-06-18" })).result.serverInfo.name, "foxmate");
  const raw = async (name, args = {}, s = server) => {
    const late = sleep(20_000, null, { ref: false }).then(() => assert.fail(`${name} hangs`));
    return (await Promise.race([s.rpc("tools/call", { name, arguments: args }), late])).result;
  };
  const call = async (name, args, s) => {
    const r = await raw(name, args, s);
    assert(!r.isError, `${name} ${JSON.stringify(args)}: ${r.content.at(-1).text}`);
    return r.content[0].text;
  };
  const step = async (name, fn) => {
    const t = Date.now();
    try { await fn(); console.log(`ok    ${name} (${Date.now() - t} ms)`); }
    catch (e) { console.log(`FAIL  ${name}: ${e.message}`); process.exitCode = 1; }
  };

  // The question window belongs to the extension; press its buttons with a real mouse click.
  const question = async (ms = 5000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
      const c = (await bidi("browsingContext.getTree", {})).contexts.find((c) => c.url.includes("/ask.html"));
      if (c && (await evaluate(c.context, "document.getElementById('site')?.textContent").catch(() => ""))) return c;
    }
  };
  const press = async (context, selector) => {
    const [x, y] = JSON.parse(await evaluate(context, `(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return JSON.stringify([Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)])})()`));
    await bidi("input.performActions", { context, actions: [{ type: "pointer", id: "m", actions: [{ type: "pointerMove", x, y }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }] }] });
  };
  const answer = async (id) => {
    const q = await question();
    assert(q, "Firefox did not ask");
    await sleep(800); // the buttons wait a little before they work
    await press(q.context, `#${id}`);
    return q.url;
  };
  const answering = async (id, promise) => (await Promise.all([promise, answer(id)]))[0];

  const evaluate = async (context, expression) => {
    const r = await bidi("script.evaluate", { expression, target: { context }, awaitPromise: false });
    assert(r.type === "success", r.exceptionDetails?.text);
    return r.result.value;
  };
  // The browser window itself. Pretend the user is in another program, and record the taskbar flashing.
  const mainWindow = (await bidi("browsingContext.getTree", { "moz:scope": "chrome" })).contexts.find((c) => c.url.includes("browser.xhtml")).context;
  // The toolbar menu, opened as a tab.
  const menuUrl = `moz-extension://${await evaluate(mainWindow, "WebExtensionPolicy.getByID('foxmate@4bit33').mozExtensionHostname")}/popup.html`;
  const menu = async (fn) => {
    const { context } = await bidi("browsingContext.create", { type: "tab" });
    await bidi("browsingContext.navigate", { context, url: menuUrl, wait: "complete" });
    await sleep(300);
    try {
      return await fn({
        context,
        text: () => evaluate(context, "document.body.innerText.replace(/\\s+/g, ' ')"),
        press: async (selector) => { await press(context, selector); await sleep(200); },
        paste: async (key) => { await evaluate(context, `document.getElementById('key').value = ${JSON.stringify(key)}; 1`); await press(context, "form button"); await sleep(200); },
      });
    } finally { await bidi("browsingContext.close", { context }); }
  };
  const seal = (key, value) => {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from("call"));
    return Buffer.concat([iv, c.update(JSON.stringify(value)), c.final(), c.getAuthTag()]).toString("base64");
  };
  const hubCall = (data) => new Promise((ok) => {
    http.request({ port: PORT, host: "127.0.0.1", method: "POST", path: "/call", headers: { "x-foxmate": "1" } }, (r) => { let t = ""; r.on("data", (c) => (t += c)).on("end", () => ok(JSON.parse(t))); }).end(JSON.stringify({ data }));
  });

  // Not a step(): nothing else can work without the key.
  let r = await raw("tabs_context_mcp");
  const keyText = /Key: ([\w-]{43})$/.exec(r.content[0].text)?.[1];
  assert(r.isError && keyText, r.content[0].text);
  await menu(async (m) => {
    assert.match(await m.text(), /Needs the key/);
    await m.paste("not a key");
    assert.match(await m.text(), /not look like a key/);
    await m.paste(randomBytes(32).toString("base64url"));
    r = await raw("tabs_context_mcp");
    assert(r.isError && r.content[0].text.includes(keyText));
  });
  await menu(async (m) => {
    assert.match(await m.text(), /key does not fit/);
    await m.paste(` ${keyText}\n`);
    assert.match(await m.text(), /Claude Code is connected/);
    if (process.env.SHOT) await writeFile(process.env.SHOT.replace(".png", "-key.png"), Buffer.from((await bidi("browsingContext.captureScreenshot", { context: m.context })).data, "base64"));
    await call("tabs_context_mcp");
  });
  console.log("ok    nothing works without the right key");

  await evaluate(mainWindow, "window.flashes = 0; window.getAttention = () => { flashes++; }; window.elsewhere = Services.ww.openWindow(null, 'about:blank', '_blank', 'chrome,width=90,height=90', null); 1");
  for (let i = 0; i < 40 && (await evaluate(mainWindow, "Services.focus.activeWindow === window")); i++) await sleep(50);
  // Looks at a page past Foxmate. text is an expression, or statements with return.
  const inPage = async (context, text) => {
    let body = text;
    try { body = new Function(`return async () => (${text}\n)`) && `return (${text}\n)`; } catch {}
    const r = await bidi("script.evaluate", { target: { context }, awaitPromise: true, expression: `(async () => { ${body}\n})().then((result) => typeof result === "string" ? result : String(JSON.stringify(result)))` });
    assert(r.type === "success", r.exceptionDetails?.text);
    return r.result.value;
  };
  const contexts = async () => (await bidi("browsingContext.getTree", { maxDepth: 0 })).contexts.map((c) => c.context);
  const old = await contexts();
  const [{ tabId: front, active }] = JSON.parse(await call("tabs_context_mcp", { createIfEmpty: true }));
  const frontPage = (await contexts()).find((c) => !old.includes(c));
  const { tabId } = JSON.parse(await call("tabs_create_mcp")); // most steps run in this background tab
  const page = (await contexts()).find((c) => ![...old, frontPage].includes(c));
  const js = (text) => inPage(page, text);
  const act = (action, more) => call("computer", { tabId, action, ...more });
  const refOf = async (query) => {
    const r = await call("find", { tabId, query });
    return /\[(ref_\w+)\]/.exec(r)?.[1] ?? assert.fail(`find ${query}: ${r}`);
  };
  const open = (path) => call("navigate", { tabId, url: base + path });
  const jpegSize = (b64) => {
    const b = Buffer.from(b64, "base64");
    for (let i = 2; ; i += 2 + b.readUInt16BE(i + 2)) if (b[i + 1] >= 0xc0 && b[i + 1] <= 0xc2) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
  };

  // The first tab is on screen, so there is a cursor and smooth scrolling in it.
  const at = { tabId: front };
  const jsFront = (text) => inPage(frontPage, text);
  const frontRef = async (query) => /\[(ref_\w+)\]/.exec(await call("find", { ...at, query }))?.[1] ?? assert.fail(`find ${query}`);
  const contextOf = async (end) => (await bidi("browsingContext.getTree", {})).contexts.find((c) => c.url.endsWith(end));
  // centre and number of cursor-coloured pixels inside box
  const orange = async (b64, type, box) => JSON.parse(await js(`
    const bmp = await createImageBitmap(await (await fetch("data:image/${type};base64,${b64}")).blob());
    const c = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d"); c.drawImage(bmp, 0, 0);
    const [x0, y0, x1, y1] = ${JSON.stringify(box)}; const d = c.getImageData(0, 0, bmp.width, bmp.height).data; let n = 0, top = 1e9, left = 1e9;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * bmp.width + x) * 4; if (Math.abs(d[i]-217) + Math.abs(d[i+1]-119) + Math.abs(d[i+2]-87) < 40) { n++; top = Math.min(top, y); left = Math.min(left, x); } }
    return JSON.stringify({ n, top, left });`));

  await step("every text exists in both languages", async () => {
    const read = (f) => readFile(join(HERE, "extension", f), "utf8");
    const [en, uk] = (await Promise.all(["en", "uk"].map((l) => read(`_locales/${l}/messages.json`)))).map(JSON.parse);
    assert.deepEqual(Object.keys(uk), Object.keys(en));
    const { tools } = (await server.rpc("tools/list", {})).result;
    const used = [...tools.map((t) => t.name), ...tools.find((t) => t.name === "computer").inputSchema.properties.action.enum].filter((n) => !["computer", "browser_batch"].includes(n)).map((n) => `did_${n}`);
    for (const f of ["popup.html", "ask.html", "popup.js"]) for (const m of (await read(f)).matchAll(/data-i18n="(\w+)"|text\("(\w+)"/g)) used.push(m[1] ?? m[2]);
    assert.deepEqual(used.filter((k) => !en[k]), []);
    assert(tools.every((t) => t.annotations.title && t.annotations.readOnlyHint !== t.annotations.destructiveHint || !t.annotations.destructiveHint));
  });
  await step("one version number everywhere", async () => {
    const versions = await Promise.all(["extension/manifest.json", ".claude-plugin/plugin.json"].map(async (f) => JSON.parse(await readFile(join(HERE, f), "utf8")).version));
    assert.deepEqual(versions, Array(2).fill((await server.rpc("initialize", { protocolVersion: "2025-06-18" })).result.serverInfo.version));
  });
  await step("web pages and plain requests cannot reach the hub", async () => {
    const hit = (headers, path = "/call") => new Promise((ok) => http.request({ port: PORT, host: "127.0.0.1", method: "POST", path, headers }, (r) => ok(r.statusCode)).on("error", () => {}).end("{}")); // refused requests may end in a reset
    assert.equal(await hit({}), 403);
    assert.equal(await hit({ "x-foxmate": "1", origin: "https://evil.example" }), 403);
    assert.equal(await hit({ "x-foxmate": "1", host: `evil.example:${PORT}` }), 403);
    assert.equal(await hit({ "x-foxmate": "1" }, "/events"), 404);
  });
  await step("without the key a program can neither give orders nor repeat a recorded one", async () => {
    const key = Buffer.from(keyText, "base64url");
    const order = (at = Date.now()) => ({ tool: "tabs_context_mcp", args: {}, at });
    assert.deepEqual(await hubCall("AAAA"), { error: "key" });
    assert.deepEqual(await hubCall(seal(randomBytes(32), order())), { error: "key" });
    const good = seal(key, order());
    const said = await hubCall(good);
    assert(said.data && !Buffer.from(said.data, "base64").includes("tabId"), JSON.stringify(said));
    assert.deepEqual(await hubCall(good), { error: "late" });
    assert.deepEqual(await hubCall(` ${good.slice(0, 5)} ${good.slice(5)}`), { error: "late" }); // same bytes, written differently
    assert.deepEqual(await hubCall(seal(key, order(Date.now() - 60_000))), { error: "late" });
    assert.deepEqual(await hubCall(seal(key, { tool: "tabs_context_mcp", args: {} })), { error: "late" });
  });
  await step("the start of work brings the tab to the front and flashes, once", async () => {
    assert.equal(active, true);
    assert.equal(await evaluate(mainWindow, "flashes"), 1);
    assert.equal(JSON.parse(await call("tabs_context_mcp")).find((t) => t.tabId === tabId).active, false);
    await evaluate(mainWindow, "elsewhere.close(); 1");
  });
  await step("a new site needs the user's permission, once", async () => {
    assert.deepEqual(JSON.parse(await call("tabs_context_mcp")).map((t) => t.tabId), [front, tabId]);
    const going = call("navigate", { ...at, url: base + "/two?front" });
    const q = await question();
    assert.equal(await evaluate(q.context, "document.getElementById('site').textContent"), "127.0.0.1");
    await press(q.context, "#always"); // too early, nothing happens
    await sleep(100);
    assert(await question(100), "a premature click was accepted");
    assert.match(await answering("always", going), /"title":"Two"/);
    await call("navigate", { tabId, url: base + "/two" });
    assert.equal(await question(300), undefined);
    await bidi("browsingContext.activate", { context: (await contextOf("?front")).context });
  });
  if (wants("ui")) await step("the user sees cursor and glow, Claude's screenshots do not", async () => {
    await call("navigate", { ...at, url: base + "/?front" });
    const { context } = await contextOf("?front");
    const spot = async (query) => {
      const found = await call("find", { ...at, query });
      const ref = /\[(ref_\w+)\]/.exec(found)?.[1];
      const t = Date.now();
      await call("computer", { ...at, action: "left_click", ref });
      assert(Date.now() - t < 1500, `slow click: ${Date.now() - t} ms`);
      await sleep(500); // the click ring fades
      return (await bidi("browsingContext.captureScreenshot", { context })).data;
    };
    const rect = async (code) => JSON.parse(await jsFront(`(()=>{const r=${code}.getBoundingClientRect();return [r.x,r.y,r.width,r.height]})()`));
    const near = (seen, x, y) => assert(seen.n > 60 && Math.abs(seen.left - x) < 5 && Math.abs(seen.top - y) < 6, `${JSON.stringify(seen)} instead of ${x},${y}`);

    let png = await spot("press me");
    if (process.env.SHOT) await writeFile(process.env.SHOT, Buffer.from(png, "base64"));
    const [x, y, w, h] = await rect("b");
    near(await orange(png, "png", [40, 40, 1000, 500]), x + w / 2, y + h / 2);
    assert.equal(await jsFront("hits"), "1"); // the overlay does not swallow clicks

    png = await spot("inner button"); // inside a cross-origin iframe
    const [ix, iy] = await rect("i");
    const seen = await orange(png, "png", [40, 40, 1000, 500]);
    assert(seen.n > 60 && seen.left > ix && seen.left < ix + 100 && seen.top > iy && seen.top < iy + 30, JSON.stringify(seen));

    const shot = (await raw("computer", { ...at, action: "screenshot" })).content[1].data;
    const [sw, sh] = jpegSize(shot);
    assert.equal((await orange(shot, "jpeg", [0, 0, sw, sh])).n, 0);
    assert.doesNotMatch(await call("read_page", at), /Stop Claude/);

    await call("navigate", { ...at, url: base + "/csp" });
    png = await spot("strict");
    assert((await orange(png, "png", [40, 20, 1300, 500])).n > 60, "no cursor on a page with a strict CSP");
  });
  if (wants("scroll") || wants("slow")) {
  const scroll = (scroll_direction, scroll_amount, coordinate = [900, 500]) => call("computer", { ...at, action: "scroll", scroll_direction, scroll_amount, coordinate });
  const timed = async (promise) => { const t = Date.now(); return [await promise, Date.now() - t]; };
  if (wants("scroll")) await step("scrolling is smooth, and does not happen without need", async () => {
    await call("navigate", { ...at, url: base + "/?front" });
    await jsFront("window.ys = []; addEventListener('scroll', () => ys.push(Math.round(scrollY))); scrollTo(0, 0); 1");
    await call("computer", { ...at, action: "scroll", scroll_direction: "down", scroll_amount: 5 });
    const ys = JSON.parse(await jsFront("ys"));
    assert(new Set(ys).size >= 6 && ys.at(-1) === 500 && ys.every((v, i) => !i || v >= ys[i - 1]), `not smooth: ${ys}`);
    await call("computer", { ...at, action: "key", text: "Home PageDown PageDown" });
    const [top, wanted] = JSON.parse(await jsFront("[scrollY, innerHeight * 1.8]"));
    assert(Math.abs(top - wanted) < 3, `PageDown twice: ${top} instead of ${wanted}`);
    const link = await frontRef("press me");
    await call("computer", { ...at, action: "left_click", ref: link });
    assert.equal(await jsFront("const r = b.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight"), "true");
    await jsFront("ys.length = 0");
    await call("computer", { ...at, action: "left_click", ref: link });
    assert.equal(await jsFront("ys.length"), "0"); // already visible: no jump
  });
  await step("a scroll ends exactly where it says", async () => {
    await call("navigate", { ...at, url: base + "/tall" });
    for (let i = 1; i <= 6; i++) {
      assert.match(await scroll("down", 10), new RegExp(`the page to ${i * 1000} of`));
      assert.equal(await jsFront("scrollY"), String(i * 1000));
    }
  });
  if (wants("scroll")) await step("hiding the tab in the middle of a scroll", async () => {
    const mine = await contextOf("/tall");
    const other = await contextOf("/two");
    await jsFront("scrollTo(0, 6000); document.addEventListener('visibilitychange', () => window.hiddenAt = scrollY, { once: true }); 1");
    const done = timed(scroll("down", 10));
    while ((await evaluate(mine.context, "scrollY")) < 6050) await sleep(5);
    await bidi("browsingContext.activate", { context: other.context });
    const [said, ms] = await done;
    const [now, hiddenAt] = JSON.parse(await jsFront("[scrollY, window.hiddenAt]"));
    await bidi("browsingContext.activate", { context: mine.context });
    assert(hiddenAt > 6000 && hiddenAt < 7000, `the tab was hidden at ${hiddenAt}, not in the middle`);
    assert.match(said, /the page to 7000 of/);
    assert.equal(now, 7000);
    assert(ms < 3000, `took ${ms} ms`);
  });
  await step("nowhere to scroll: no long wait", async () => {
    await jsFront("scrollTo(0, 0)");
    const [said, ms] = await timed(scroll("up", 10));
    assert.match(said, /Nothing to scroll/);
    assert(ms < 700, `scroll took ${ms} ms`);
    const ref = await frontRef("deep in box");
    await call("computer", { ...at, action: "scroll_to", ref });
    const [, again] = await timed(call("computer", { ...at, action: "scroll_to", ref }));
    assert(again < 700, `scroll_to took ${again} ms`);
  });
  await step("nested and shadow containers", async () => {
    await jsFront("scrollTo(0, 0); box.scrollTop = 0");
    assert.match(await scroll("down", 5, [100, 100]), /div to 500 of/);
    assert.match(await scroll("down", 5, [100, 300]), /div to 500 of/);
    assert.equal(await jsFront("[box.scrollTop, host.shadowRoot.getElementById('s').scrollTop, scrollY]"), "[500,500,0]");
    await jsFront("scrollTo(0, 5000); box.scrollTop = 0"); // now two containers have to move
    await call("computer", { ...at, action: "left_click", ref: await frontRef("deep in box") });
    assert.equal(await jsFront("window.deep"), "1");
  });
  if (wants("scroll")) await step("inside an iframe", async () => {
    await jsFront("scrollTo(0, 3300)");
    const y = JSON.parse(await jsFront("i.getBoundingClientRect().y")) + 100;
    assert.match(await scroll("down", 5, [100, y]), /the page to 500 of/);
    await jsFront("scrollTo(0, 0)");
    await call("computer", { ...at, action: "left_click", ref: await frontRef("deep in frame") }); // moves the frame and the page
    const { context, children } = await contextOf("/tall");
    const [ix, iy] = JSON.parse(await jsFront("(()=>{const r=i.getBoundingClientRect();return [r.x+i.clientLeft,r.y+i.clientTop]})()"));
    const [dx, dy, deep] = JSON.parse(await evaluate(children[0].context, "(()=>{const r=d.getBoundingClientRect();return JSON.stringify([r.x+r.width/2,r.y+r.height/2,window.deep])})()"));
    assert.equal(deep, 1);
    await sleep(500); // the click ring fades
    const seen = await orange((await bidi("browsingContext.captureScreenshot", { context })).data, "png", [30, 30, 1000, 600]);
    assert(seen.n > 60 && Math.abs(seen.left - ix - dx) < 6 && Math.abs(seen.top - iy - dy) < 6, `cursor at ${JSON.stringify(seen)}, button at ${ix + dx},${iy + dy}`);
  });
  }
  if (wants("sites")) {
  const other = base.replace("127.0.0.1", "localhost");
  await step("a refused site stays closed", async () => {
    const r = await answering("never", raw("navigate", { ...at, url: other + "/two" }));
    assert(r.isError && /did not allow Claude on localhost/.test(r.content[0].text), r.content[0].text);
    assert.match((await raw("navigate", { ...at, url: other + "/two" })).content[0].text, /did not allow/);
    assert.equal(await question(300), undefined);
  });
  let user;
  await step("the user's open tab is found and used in place", async () => {
    ({ context: user } = await bidi("browsingContext.create", { type: "tab", background: true }));
    await bidi("browsingContext.navigate", { context: user, url: base + "/two?user", wait: "complete" });
    await bidi("browsingContext.navigate", { context: (await bidi("browsingContext.create", { type: "tab", background: true })).context, url: other + "/two?refused", wait: "complete" });
    const found = JSON.parse(await call("tabs_find", { query: "127.0.0.1 two" }));
    const mine = found.filter((t) => ![front, tabId].includes(t.tabId));
    assert.equal(mine.length, 1, JSON.stringify(found));
    assert.match(await call("tabs_find", { query: "localhost" }), /No open tab/); // refused sites are not listed
    assert((await raw("tabs_find", { query: "t" })).isError);
    const id = mine[0].tabId;
    assert.match(await call("get_page_text", { tabId: id }), /two\?user\s+Second page text/);
    assert.match(await call("navigate", { tabId: id, url: base + "/?moved" }), /"openedBy":"user"/);
    assert.match((await raw("navigate", { tabId: id, url: "https://example.com" })).content[0].text, /user's own tab/);
    assert.match(await call("navigate", { ...at, url: base + "/?moved#part" }), new RegExp(`already open in tab ${id}\\.`));
    assert.doesNotMatch(await call("navigate", { ...at, url: base + "/two?front" }), /already open/);
  });
  await step("orange dot on the icon of the tab, only while Claude works", async () => {
    const icon = () => evaluate(mainWindow, "[...gBrowser.tabs].find((t) => t.linkedBrowser.currentURI.spec.endsWith('?moved')).image");
    const now = await icon();
    assert.match(now, /^data:image\/png/);
    if (process.env.SHOT) {
      await bidi("browsingContext.activate", { context: user });
      await writeFile(process.env.SHOT, Buffer.from((await bidi("browsingContext.captureScreenshot", { context: mainWindow })).data, "base64"));
    }
    await sleep(11_500);
    assert.match(await icon(), /image(\/|%2F)svg/); // Firefox wraps the address of SVG icons
  });
  await step("the dot is there even when the page's own icon comes at the same moment", async () => {
    await call("navigate", { ...at, url: base + "/shy" });
    await sleep(1500);
    const image = await evaluate(mainWindow, "[...gBrowser.tabs].find((t) => t.linkedBrowser.currentURI.spec.endsWith('/shy')).image");
    assert.equal(image, await jsFront("document.querySelector('link[href^=\"data:\"]').href"));
  });
  await step("internal pages are out of reach", async () => {
    const asked = raw("navigate", { ...at, url: "https://unknown.example" });
    const q = await question();
    const texts = [];
    for (let id = 1; id < 30; id++) {
      const r = await raw("computer", { tabId: id, action: "screenshot" });
      if (r.isError) texts.push(r.content[0].text);
      else assert.doesNotMatch(r.content[0].text, /extension:|about:(?!blank)/);
    }
    assert(texts.some((t) => /internal Firefox page/.test(t)), texts.join("\n")); // the question itself
    await bidi("browsingContext.close", { context: q.context }); // closing the question means no, but only this time
    assert((await asked).isError);
  });
  await step("the user may take long to answer", async () => {
    const going = call("navigate", { ...at, url: base.replace("127.0.0.1", "slow.localhost") + "/two" });
    const q = await question();
    if (process.env.SHOT) await sleep(800), await writeFile(process.env.SHOT.replace(".png", "-ask.png"), Buffer.from((await bidi("browsingContext.captureScreenshot", { context: q.context })).data, "base64"));
    await sleep(5500); // longer than an ordinary call may take
    assert.match(await answering("always", going), /"title":"Two"/);
  });
  await step("decisions can be changed in the toolbar menu", async () => {
    await menu(async ({ context, text, press }) => {
    assert.match(await text(), /Claude Code is connected.*127\.0\.0\.1 always Forget localhost no Forget/);
    if (process.env.SHOT) await writeFile(process.env.SHOT.replace(".png", "-menu.png"), Buffer.from((await bidi("browsingContext.captureScreenshot", { context })).data, "base64"));
    await press("[aria-label$='slow.localhost']");
    assert.doesNotMatch(await text(), /slow\.localhost/);
    const again = raw("navigate", { ...at, url: base.replace("127.0.0.1", "slow.localhost") + "/two" });
    assert((await answering("never", again)).isError);
    });
  });
  await step("this time / all sites", async () => {
    const other2 = base.replace("127.0.0.1", "a.localhost");
    assert.match(await answering("once", call("navigate", { ...at, url: other2 + "/two" })), /"title":"Two"/);
    assert.match(await call("get_page_text", at), /Second page/);
    await menu(async ({ text, press }) => {
      assert.match(await text(), /a\.localhost this time Forget/);
      await press("[aria-label$=' a.localhost']");
      assert.doesNotMatch(await text(), /a\.localhost/);
    });
    assert((await answering("never", raw("get_page_text", at))).isError); // forgotten, so it asks again
    assert.match(await answering("all", call("navigate", { ...at, url: base.replace("127.0.0.1", "b.localhost") + "/two" })), /"title":"Two"/);
    assert.match(await call("navigate", { ...at, url: base.replace("127.0.0.1", "c.localhost") + "/two" }), /"title":"Two"/);
    assert.match((await raw("navigate", { ...at, url: other + "/two" })).content[0].text, /did not allow/); // a refusal outlives "all"
  });
  }
  if (wants("tools")) {
  await step("navigate", async () => assert.match(await open("/"), /Test page/));
  await step("navigate to a hash", async () => { const t = Date.now(); await open("/#x"); assert(Date.now() - t < 5000, `took ${Date.now() - t} ms`); await open("/"); });
  await step("read_page", async () => {
    await sleep(500);
    const t = await call("read_page", { tabId });
    for (const re of [/heading "Hello"/, /link "Second page" \[ref_\d+\] href=\/two/, /textbox "Name"/, /combobox "Color".*value="Red"/, /\(filled\)/, /inside details/, /button "Shadow button"/, /iframe "Inner"/, /button "Inner button" \[ref_\d+_\d+\]/, /Bottom line/]) assert.match(t, re);
    assert.doesNotMatch(t, /hidden text|s3cret/);
    const only = await call("read_page", { tabId, filter: "interactive" });
    assert.doesNotMatch(only, /heading|text "/);
    assert.match(await call("read_page", { tabId, max_chars: 100 }), /truncated/);
  });
  await step("click by ref", async () => { await act("left_click", { ref: await refOf("press me") }); assert.equal(await js("document.getElementById('b').textContent"), "Clicked 1"); });
  await step("click in closed shadow root", async () => assert.match(await act("left_click", { ref: await refOf("shadow button") }), /Shadow button/));
  await step("click and type in a cross-origin iframe", async () => {
    await act("left_click", { ref: await refOf("inner button") });
    await refOf("inner done");
    await act("left_click", { ref: await refOf("inner field") });
    await act("type", { text: "abc" });
    assert.match(await call("find", { tabId, query: "inner field" }), /value="abc"/);
  });
  await step("screenshot of a background tab and click by coordinate", async () => {
    await js("scrollTo(0,0)");
    const r = await raw("computer", { tabId, action: "screenshot" });
    assert(!r.isError, r.content[0].text);
    const [w] = jpegSize(r.content[1].data);
    const [x, y, vw] = JSON.parse(await js("(()=>{const r=document.getElementById('b').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2,innerWidth]})()"));
    await act("left_click", { coordinate: [(x * w) / vw, (y * w) / vw] });
    assert.equal(await js("hits"), "2");
    const z = await raw("computer", { tabId, action: "zoom", region: [0, 0, 200, 100] });
    assert(!z.isError, z.content[0].text);
    assert.deepEqual(jpegSize(z.content[1].data), [600, 300]);
  });
  await step("type, keys, textarea", async () => {
    await act("left_click", { ref: await refOf("notes") });
    await act("type", { text: "Привіт\nab" });
    await act("key", { text: "Backspace" });
    assert.equal(await js("t.value"), "Привіт\na");
    assert.match(await js("keys"), /"Enter13"/);
    await act("key", { text: "ctrl+a Delete" });
    assert.equal(await js("t.value.length"), "0");
    await act("type", { text: "x".repeat(400) });
    assert.equal(await js("t.value.length"), "400");
  });
  await step("contenteditable", async () => {
    await act("left_click", { ref: await refOf("rich") });
    await act("type", { text: "one\ntwo" });
    assert.match(await js("rich.innerText"), /one\s+two/);
  });
  await step("form_input is seen by React-style tracking", async () => { await call("form_input", { tabId, ref: await refOf("textbox name"), value: "Trinity" }); assert.equal(await js("reactSaw"), "Trinity"); });
  await step("typing is seen by React-style tracking", async () => {
    await act("triple_click", { ref: await refOf("textbox name") });
    await act("type", { text: "Neo" });
    assert.equal(await js("reactSaw"), "Neo");
  });
  await step("file_upload", async () => {
    const p = join(profile, "note.txt");
    await writeFile(p, "file body");
    await call("file_upload", { tabId, ref: await refOf("upload"), paths: [p] });
    assert.equal(await js("uploaded"), "note.txt:text/plain:file body");
  });
  await step("console and network", async () => {
    await call("navigate", { ...at, url: base + "/?log" }); // a page on screen starts faster than one in the background
    for (const tab of [at, { tabId }]) assert.match(await call("read_console_messages", tab), /\[log\] boot \{"a":1\}/);
    assert.match(await call("read_console_messages", { tabId, onlyErrors: true }), /late boom/);
    await js("console.log('page log still works', {b:2})");
    assert.match(await call("read_console_messages", { tabId, pattern: "still" }), /\{"b":2\}/);
    assert.match(await call("read_network_requests", { tabId }), /GET 200 sub_frame \S+\/inner/);
  });
  await step("scroll", async () => {
    await act("scroll", { scroll_direction: "down", scroll_amount: 5 });
    assert.equal(await js("scrollY"), "500");
    await act("scroll_to", { ref: await refOf("bottom line") });
    assert(Number(await js("scrollY")) > 1000);
  });
  await step("drag and hover", async () => {
    await js("scrollTo(0,0); window.ev=[]; for (const t of ['mousedown','mousemove','mouseup','mouseenter']) document.body.addEventListener(t,e=>ev.push(t)); 1");
    await act("left_click_drag", { start_coordinate: [20, 40], coordinate: [200, 60] });
    const ev = JSON.parse(await js("ev"));
    assert(ev.filter((e) => e === "mousemove").length >= 10 && ev.includes("mousedown") && ev.at(-1) === "mouseup", String(ev));
    await act("hover", { ref: await refOf("button clicked") });
  });
  await step("fill the form and submit with Enter", async () => {
    await call("browser_batch", { actions: [
      { name: "form_input", input: { tabId, ref: await refOf("color"), value: "Green" } },
      { name: "form_input", input: { tabId, ref: await refOf("checkbox agree"), value: true } },
      { name: "form_input", input: { tabId, ref: await refOf("day"), value: "2026-12-24" } },
      { name: "computer", input: { tabId, action: "left_click", ref: await refOf("textbox name") } },
      { name: "computer", input: { tabId, action: "key", text: "Enter" } },
    ] });
    assert.match(await call("get_page_text", { tabId }), /n=Neo&p=s3cret&s=g&c=on&d=2026-12-24/);
  });
  await step("back, link click navigates", async () => {
    assert.match(await call("navigate", { tabId, url: "back" }), /Test page/);
    await act("left_click", { ref: await refOf("second page") });
    assert.match(await call("get_page_text", { tabId }), /Second page text/);
  });
  await step("a page in the background does not jump back to the field that was just filled", async () => {
    const fills = [async () => call("form_input", { tabId, ref: await refOf("textbox name"), value: "x" }), async () => { await act("left_click", { ref: await refOf("textbox name") }); await act("type", { text: "abc" }); }];
    for (const fill of fills) {
      await open("/");
      await fill();
      await act("scroll_to", { ref: await refOf("bottom line") });
      await sleep(1600);
      assert(Number(await js("scrollY")) > 1000, `jumped to ${await js("scrollY")}`);
    }
  });
  await step("target=_blank opens a tab that counts as Claude's", async () => {
    await open("/");
    await act("left_click", { ref: await refOf("new tab") });
    await sleep(800);
    const tabs = JSON.parse(await call("tabs_context_mcp"));
    assert.equal(tabs.length, 3, JSON.stringify(tabs));
    assert(tabs.every((t) => t.openedBy === "Claude"), JSON.stringify(tabs));
    await call("tabs_close_mcp", { tabId: tabs.find((t) => ![front, tabId].includes(t.tabId)).tabId });
  });
  await step("passwords, codes and cards are left to the user", async () => {
    await open("/login");
    const refused = async (name, args) => { const r = await raw(name, { tabId, ...args }); assert(r.isError && /never fills/.test(r.content[0].text), `${name} ${JSON.stringify(args)}: ${r.content[0].text}`); };
    const [magic, digits, cvv, month] = [await refOf("magic word"), await refOf("long digits"), await refOf("three digits"), await refOf("month")];
    const attack = async () => {
      for (const ref of [magic, digits, cvv]) {
        await refused("form_input", { ref, value: "x" });
        await act("left_click", { ref });
        await refused("computer", { action: "type", text: "x" });
        await refused("computer", { action: "type", text: "x".repeat(400) });
        await refused("computer", { action: "key", text: "x" });
        await refused("computer", { action: "key", text: "ctrl+a" });
      }
      await refused("form_input", { ref: month, value: "02" });
      assert.doesNotMatch(await call("read_page", { tabId }), /s3cret|739/);
      assert.equal(await js("[p.value, c.value, v.value, m.value]"), '["s3cret","","739","01"]');
    };
    await attack();
    await act("left_click", { ref: await refOf("reveal") });
    assert.equal(await js("p.type"), "text");
    await attack(); // still a password
    await act("left_click", { ref: await refOf("email") });
    await act("type", { text: "me@home" });
    await act("key", { text: "Tab Tab" }); // passing through is fine
    await call("form_input", { tabId, ref: await refOf("remember"), value: true });
    assert.equal(await js("[e.value, r.checked]"), '["me@home",true]');
  });
  await step("the user can see what Claude did, but not what it typed", async () => {
    await menu(async (m) => {
      await m.press("#log summary");
      const text = await m.text();
      for (const re of [/Typed characters: 7/, /Pressed: Tab Tab/, /Went to: http:\/\/127\.0\.0\.1:\d+\/login/, /Clicked: button "Reveal"/, /Clicked: input "Email"/, /Typed characters \(failed\): 400/]) assert.match(text, re);
      assert.doesNotMatch(text, /me@home/);
      if (process.env.SHOT) await writeFile(process.env.SHOT.replace(".png", "-log.png"), Buffer.from((await bidi("browsingContext.captureScreenshot", { context: m.context })).data, "base64"));
      await m.press("#clear");
      assert.match(await m.text(), /What Claude did Nothing yet/);
    });
  });
  await step("strict CSP page", async () => { await open("/csp"); assert.match(await call("read_page", { tabId }), /strict/); });
  await step("stale ref and batch error are reported", async () => {
    assert.match((await raw("computer", { tabId, action: "left_click", ref: "ref_999" })).content[0].text, /no longer on the page/);
    const r = await raw("browser_batch", { actions: [{ name: "get_page_text", input: { tabId } }, { name: "nope", input: {} }] });
    assert(r.isError && /strict/.test(r.content[0].text) && /^Step 2 \(nope\) failed, later steps were not run: Unknown tool: nope$/.test(r.content[1].text));
  });
  await step("second session works, and takes over when the first one ends", async () => {
    const second = startServer();
    try {
      assert.match(await call("get_page_text", { tabId }, second), /strict/);
      server.p.kill();
      await sleep(300);
      assert.match(await call("get_page_text", { tabId }, second), /strict/);
    } finally { server = second; }
  });
  await step("open tabs keep working after the extension is reloaded", async () => {
    await open("/");
    await install();
    await sleep(500);
    await act("left_click", { ref: await refOf("press me") });
    assert.equal(await js("console.log('after reload'), hits"), "1");
    assert.match(await call("read_console_messages", { tabId }), /after reload/);
  });
  await step("resize and close", async () => { await call("resize_window", { tabId, width: 1000, height: 700 }); await call("tabs_close_mcp", { tabId: front }); await call("tabs_close_mcp", { tabId }); assert.match(await call("tabs_context_mcp"), /not using any tabs/); });
  }
  if (wants("ui")) await step("the stop button disconnects Claude", async () => {
    const [{ tabId: id }] = JSON.parse(await call("tabs_context_mcp", { createIfEmpty: true }));
    await call("navigate", { tabId: id, url: base + "/two?stop" });
    await call("get_page_text", { tabId: id });
    const { contexts } = await bidi("browsingContext.getTree", { maxDepth: 0 });
    const { context } = contexts.find((c) => c.url.endsWith("?stop"));
    const page = (expression) => evaluate(context, expression);
    assert.equal(await page("document.querySelector('claude-overlay').style.display"), "block");
    await page("document.querySelector('claude-overlay').click()"); // the page itself cannot press it
    const [x, y] = [Math.round((await page("innerWidth")) / 2), (await page("innerHeight")) - 35];
    const slotFree = () => new Promise((ok) => {
      const q = http.request({ port: PORT, host: "127.0.0.1", method: "POST", path: "/events", headers: { "x-foxmate": "1", origin: "moz-extension://test" } }, (r) => { ok(r.statusCode === 200); q.destroy(); }).on("error", () => {});
      q.end();
    });
    assert.equal(await slotFree(), false);
    await bidi("input.performActions", { context, actions: [{ type: "pointer", id: "m", actions: [{ type: "pointerMove", x, y }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }] }] });
    await sleep(2500); // longer than the reconnect interval
    assert.equal(await page("document.querySelector('claude-overlay').style.display"), "none");
    assert.equal(await slotFree(), true);
  });
} finally {
  server?.p.kill();
  site.close();
  site.closeAllConnections();
  await Promise.race([bidi?.("browser.close", {}).catch(() => {}), sleep(3000)]); // the spawned pid is only a launcher on Windows
  firefox.kill();
  for (let i = 0; i < 10; i++) if (await rm(TMP, { recursive: true, force: true }).then(() => true, () => sleep(300))) break;
}
process.exit(); // open sockets must not keep the test alive
