(() => {
  "use strict";

  const preference = "osr_motion_lab_ui_lang";
  const dictionaries = [window.OSR_UI_STRINGS, window.OSR_RUNTIME_STRINGS].filter(Boolean);
  const select = document.getElementById("language-select");
  let language;

  function supported(value) {
    return value === "en" || value === "zh";
  }

  function savedPreference() {
    // Each local preview gets its own port. A host-only cookie lets a new
    // preview reuse the language selected in a previous session.
    try {
      const item = document.cookie.split(";").map(part => part.trim())
        .find(part => part.startsWith(preference + "="));
      const value = item?.slice(preference.length + 1);
      if (supported(value)) return value;
    } catch { /* Storage can be disabled by the browser. */ }
    try {
      const value = localStorage.getItem(preference);
      if (supported(value)) return value;
    } catch { /* Keep the current tab usable with no storage. */ }
    return null;
  }

  function browserLanguage() {
    const tag = navigator.languages?.[0] || navigator.language || "";
    return /^zh(?:-|$)/i.test(tag) ? "zh" : "en";
  }

  function t(key, params = {}) {
    for (const dictionary of dictionaries) {
      const source = dictionary[language]?.[key];
      if (typeof source === "string") {
        return source.replace(/\{(\w+)\}/g, (match, name) =>
          Object.hasOwn(params, name) ? String(params[name]) : match);
      }
    }
    return key;
  }

  function apply(next) {
    if (!supported(next) || next === language) return;
    language = next;
    const html = document.documentElement;
    html.lang = next === "zh" ? "zh-CN" : "en";
    const title = next === "zh" ? html.dataset.titleZh : html.dataset.titleEn;
    if (title) document.title = title;
    if (select) select.value = next;
    for (const node of document.querySelectorAll("[data-i18n]")) {
      node.textContent = t(node.dataset.i18n);
    }
    for (const node of document.querySelectorAll("[data-i18n-aria]")) {
      node.setAttribute("aria-label", t(node.dataset.i18nAria));
    }
    for (const node of document.querySelectorAll("[data-language-section]")) {
      node.hidden = node.dataset.languageSection !== next;
    }
    window.dispatchEvent(new Event("osr-language-change"));
  }

  let tabPreference = null;
  function refresh() {
    apply(savedPreference() || tabPreference || browserLanguage());
  }

  window.OSRLocale = {t, get language() { return language; }};
  select?.addEventListener("change", () => {
    const next = select.value;
    if (!supported(next)) return;
    tabPreference = next;
    try {
      document.cookie = preference + "=" + next + "; Path=/; Max-Age=31536000; SameSite=Strict";
    } catch { /* The tab can still use local storage or its in-memory choice. */ }
    try {
      localStorage.setItem(preference, next);
    } catch { /* The cookie or in-memory choice is sufficient. */ }
    apply(next);
  });
  window.addEventListener("storage", event => {
    if (event.key === preference) refresh();
  });
  window.addEventListener("pageshow", refresh);
  window.addEventListener("focus", refresh);
  window.addEventListener("languagechange", refresh);
  refresh();
})();
