"use strict";
document.getElementById("site").textContent = decodeURIComponent(location.search.slice(1));
const buttons = [...document.querySelectorAll("button")];
for (const b of buttons)
  b.addEventListener("click", (e) => e.isTrusted && browser.runtime.sendMessage({ answer: b.id }));
// The window can pop up under a click or a key press meant for something else.
setTimeout(() => buttons.forEach((b) => (b.disabled = false)), 700);
