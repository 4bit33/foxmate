"use strict";
const text = browser.i18n.getMessage;
document.documentElement.lang = text("@@ui_locale").replace("_", "-");
for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = text(el.dataset.i18n);
