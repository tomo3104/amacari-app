// ==UserScript==
// @name         Amacari リンクを裏タブで開く（PC用）
// @namespace    amacari
// @version      1.0
// @description  PCでAmacariのリンク（メルカリ・Amazon・Keepa等）を押すと、新しいタブを裏で開き、Amacariの画面に留まる
// @match        https://tomo3104.github.io/amacari-app/*
// @grant        GM_openInTab
// @run-at       document-start
// ==/UserScript==

// 2026-12-03：ページ側のスクリプトからはChromeに「裏で開く」をさせられない（試したが手前に来た）ため、
// Tampermonkeyの GM_openInTab（active:false）で開く。Ctrl・Shift付きのクリックや中クリックはブラウザ標準のまま。
(function () {
  "use strict";
  window.addEventListener("click", function (e) {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const a = e.target && e.target.closest && e.target.closest("a[href]");
    if (!a) return;
    let url;
    try { url = new URL(a.href, location.href); } catch (_) { return; }
    if (!/^https?:$/.test(url.protocol) || url.origin === location.origin) return;
    e.preventDefault();
    GM_openInTab(url.href, { active: false, insert: true, setParent: true });
  }, true);
})();
