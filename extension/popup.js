"use strict";
const $ = (id) => document.getElementById(id);
const tell = async (ui, value) => render(await browser.runtime.sendMessage({ ui, value }));

const make = (tag, content) => Object.assign(document.createElement(tag), { textContent: content });
const row = (...parts) => {
  const li = document.createElement("li");
  li.append(...parts);
  return li;
};
const fill = (id, rows) => $(id).replaceChildren(...(rows.length ? rows : [make("li", text("nothing"))]));

function render({ paused, connected, askNew, allowJs, sites, journal, pairing, badKey }) {
  $("status").textContent = text(badKey ? "notKey" : paused ? "off" : pairing === "none" ? "needKey" : pairing === "wrong" ? "wrongKey" : connected ? "connected" : "waiting");
  $("on").checked = !paused;
  $("askNew").checked = askNew;
  $("allowJs").checked = allowJs;
  $("pair").open = pairing !== "ok";
  if (!badKey) $("key").value = "";

  fill("sites", Object.entries(sites).sort().map(([site, rule]) => {
    const forget = make("button", text("forget"));
    forget.setAttribute("aria-label", text("forgetFor", site));
    forget.addEventListener("click", () => tell("forget", site));
    return row(make("span", site), make("em", text({ allow: "ruleAllow", deny: "ruleDeny", once: "ruleOnce" }[rule])), forget);
  }));
  fill("journal", journal.toReversed().map(({ at, site, what, detail, failed }) => {
    const did = text(`did_${what}`) || what;
    const line = make("span", did + (failed ? ` (${text("failed")})` : "") + (detail && `: ${detail}`));
    const when = new Date(at).toLocaleString(document.documentElement.lang, { dateStyle: "short", timeStyle: "short" });
    line.append(make("small", when + (site && ` · ${site}`)));
    return row(line);
  }));
}

$("on").addEventListener("change", (e) => tell("paused", !e.target.checked));
$("askNew").addEventListener("change", (e) => tell("askNew", e.target.checked));
$("allowJs").addEventListener("change", (e) => tell("allowJs", e.target.checked));
$("clear").addEventListener("click", () => tell("clearJournal"));
document.querySelector("form").addEventListener("submit", (e) => {
  e.preventDefault();
  tell("key", $("key").value);
});
tell("get");
