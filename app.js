// GAS Web AppのデプロイURL（/exec で終わるもの）に置き換えてください
const GAS_URL = "https://script.google.com/macros/s/AKfycbz6W83NlKgz8ieDfRrXL2AfaPWo4xFqv_8vr5NT1-NQglc1tuOC50uT-CWEHrG95c64/exec";

// 2026-09-12追加：GASのWebアプリは同一URLへのGETリクエストをGoogle側で
// キャッシュすることがあり、「リロードしても件数が変わらない」原因になっていた
// （RTタブでシミュレーション上21件残るはずが実際には1件しか表示されない、
// という食い違いから発覚）。毎回ユニークなクエリパラメータを付けてキャッシュを回避する。
function gasUrl(action, params) {
  const usp = new URLSearchParams(Object.assign({ action, _: Date.now() }, params || {}));
  return `${GAS_URL}?${usp.toString()}`;
}

// GASはCORSプリフライト(OPTIONS)を処理できないため、
// POSTは text/plain で送ってブラウザに preflight を発生させない
//
// 2026-08-31追加：スマホでのスワイプ中に画面ロック・回線切替（WiFi⇔4G）等で
// fetch自体が失敗するケースがあり、以前はリトライなしで即「保存に失敗しました」
// 表示になっていた。writeJudgment側は毎回シートの現在値を読んでから書き込む
// 作りのため多重送信しても壊れない。ここで最大2回まで自動再送してから諦める。
async function gasPost(action, body, attempt) {
  attempt = attempt || 1;
  try {
    return await fetch(gasUrl(action), {
      method: "POST",
      body: JSON.stringify(body),
    });
  } catch (err) {
    if (attempt < 3) {
      await new Promise(r => setTimeout(r, 500 * attempt));
      return gasPost(action, body, attempt + 1);
    }
    throw err;
  }
}

// 2026-09-22追加：書き込み(gasPost)にはリトライがあるのに、読み込み（カード取得等の
// GET）には無く、スマホでの回線切替の一瞬の途切れだけで各タブが即「読み込みに失敗
// しました」になっていた。同じ理由・同じリトライ回数で読み込み側にも追加する。
//
// 2026-09-22さらに修正：上記のリトライはfetch()自体が例外を投げた場合（DNS・接続
// 拒否等）しか拾えておらず、「fetch自体は成功したがGAS側が実行エラーのHTMLページを
// 返した／レスポンスがJSONとして壊れている」ケースは1回目の失敗で即座に諦めていた
// （呼び出し側でres.json()する際にSyntaxErrorになるが、それはgasFetchの外）。
// これがリトライ追加後も「読み込みに失敗しました」が変わらず頻発していた原因と考え、
// fetch＋レスポンス検証＋JSONパースまでを丸ごとリトライ対象にし、パース済みデータを
// 直接返す形に変更した（呼び出し側の`res.json()`は不要になる）。
async function gasFetch(action, params, attempt) {
  attempt = attempt || 1;
  try {
    const res = await fetch(gasUrl(action, params));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (attempt < 3) {
      await new Promise(r => setTimeout(r, 500 * attempt));
      return gasFetch(action, params, attempt + 1);
    }
    throw err;
  }
}

const state = {
  cards: [],
  lateCards: [],        // 普段は隠している後回しカード
  sort: "rank",
  lastRejected: null,   // 巻き戻し用：直前に却下したカード
  pendingReject: null,  // 理由選択待ちのカード
  pendingRejectSource: "amacari", // 理由選択待ちカードの種類："amacari" or "furima"
  pendingPurchase: null,  // 仕入れ状況選択待ちのカード（2026-09-02追加：右スワイプ時に仕入確定/仕入候補/キャンセルを選ばせる）
  pendingPurchaseSource: "amacari",
  skipStack: [],        // 後回し（上スワイプ）したカードのスタック：下スワイプで呼び戻す
  swipeBlocked: false,  // 理由選択中はスワイプ不可
  pendingAsinFix: null, // ASIN修正待ちのカード
  totalCount: 0,        // 読み込み時点の精査待ち件数（進捗表示の分母）

  // フリマウォッチ監視タブ用
  furimaCards: [],
  furimaLateCards: [],
  furimaLastRejected: null,
  furimaSkipStack: [],
  furimaTotalCount: 0,
  furimaAccount: "",

  // 発掘（説明文リサーチ）タブ用
  descCards: [],
  descLastRejected: null,
  descSkipStack: [],
  descTotalCount: 0,

  // リアルタイムリサーチタブ用
  rtCards: [],
  rtLateCards: [],
  rtLastRejected: null,
  rtSkipStack: [],
  rtTotalCount: 0,

  // リピート検索タブ用
  rsCards: [],
  rsLastRejected: null,
  rsSkipStack: [],
  rsTotalCount: 0,
};

const els = {
  stack: document.getElementById("card-stack"),
  empty: document.getElementById("empty-message"),
  sortSelect: document.getElementById("sort-select"),
  undoBtn: document.getElementById("undo-btn"),
  progressLabel: document.getElementById("progress-label"),
  tabs: document.querySelectorAll(".tab"),
  reviewView: document.getElementById("review-view"),
  archiveView: document.getElementById("archive-view"),
  archiveList: document.getElementById("archive-list"),
  archiveEmpty: document.getElementById("archive-empty"),
  archiveModeSelect: document.getElementById("archive-mode-select"),
  archiveSortSelect: document.getElementById("archive-sort-select"),
  autoRejectedList: document.getElementById("auto-rejected-list"),
  furimaView: document.getElementById("furima-view"),
  furimaStack: document.getElementById("furima-card-stack"),
  furimaEmpty: document.getElementById("furima-empty-message"),
  furimaProgressLabel: document.getElementById("furima-progress-label"),
  furimaUndoBtn: document.getElementById("furima-undo-btn"),
  furimaAccountSelect: document.getElementById("furima-account-select"),
  descView: document.getElementById("desc-view"),
  descStack: document.getElementById("desc-card-stack"),
  descEmpty: document.getElementById("desc-empty-message"),
  descProgressLabel: document.getElementById("desc-progress-label"),
  descUndoBtn: document.getElementById("desc-undo-btn"),
  rtView: document.getElementById("rt-view"),
  rtStack: document.getElementById("rt-card-stack"),
  rtEmpty: document.getElementById("rt-empty-message"),
  rtProgressLabel: document.getElementById("rt-progress-label"),
  rtUndoBtn: document.getElementById("rt-undo-btn"),
  rsView: document.getElementById("rs-view"),
  rsStack: document.getElementById("rs-card-stack"),
  rsEmpty: document.getElementById("rs-empty-message"),
  rsProgressLabel: document.getElementById("rs-progress-label"),
  rsUndoBtn: document.getElementById("rs-undo-btn"),
  asinFixModal: document.getElementById("asin-fix-modal"),
  asinFixOld: document.getElementById("asin-fix-old"),
  asinFixNew: document.getElementById("asin-fix-new"),
  asinFixPrice: document.getElementById("asin-fix-price"),
  modal: document.getElementById("reason-modal"),
  reasonGrid: document.querySelector(".reason-grid"),
  otherInput: document.getElementById("reason-other-input"),
  otherText: document.getElementById("reason-other-text"),
  otherSubmit: document.getElementById("reason-other-submit"),
  // 2026-12-24：全部タブ
  allView: document.getElementById("all-view"),
  allStack: document.getElementById("all-card-stack"),
  allEmpty: document.getElementById("all-empty-message"),
  allProgressLabel: document.getElementById("all-progress-label"),
  allSummary: document.getElementById("all-summary"),
  allUndoBtn: document.getElementById("all-undo-btn"),
  allBackBtn: document.getElementById("all-back-btn"),
};

// ---------- 位置の保存・復元（localStorage） ----------

const POS_KEY = "amacari_pos";

function savePosition() {
  if (lateOpen.amacari) return; // 後回しを見ている間は、普段の山の位置を上書きしない
  if (state.cards.length === 0) {
    localStorage.removeItem(POS_KEY);
    return;
  }
  localStorage.setItem(POS_KEY, JSON.stringify({
    row: state.cards[0].row,
    sort: state.sort,
    total: state.totalCount,
    v: 2, // 2026-12-22：totalに後回し分を含めない
  }));
}

function restorePosition() {
  try {
    const saved = JSON.parse(localStorage.getItem(POS_KEY) || "null");
    if (!saved || saved.sort !== state.sort) return;
    const idx = state.cards.findIndex(c => c.row === saved.row);
    if (idx > 0) {
      state.cards = [...state.cards.slice(idx), ...state.cards.slice(0, idx)];
      if (saved.v === 2) state.totalCount = Math.max(saved.total, state.cards.length);
    }
  } catch (_) {}
}

// 2026-12-19追加：当たりがほぼ出ないカードを見分ける（12/22から普段は隠す。下の LATE_SRC）。
// 根拠：12/16〜18に検知して手で判定した766枚のうち、本体がカート・カートなし（月3個未満）・売れる目安31日超・
// 目安なし（あわせて323枚）は仕入れ対象0枚、残りの443枚から30枚。
// 優先・高回転薄利・様子見中と、販売数を調べ中（qsなし）のカードは対象外。
const LATE_DAYS_OVER = 30;
function isLateCard(card) {
  const q = card.qs;
  if (!q || card.priority || card.thin_fast || card.watch_until) return false;
  if (q.buybox === "Amazon本体") return true;
  // 品切れぎみ（カートなしでも月3個以上）は当たりが約5%あるので、目安が長くても隠さない
  if (q.buybox === "なし") return !(Number(q.avg) >= CART_NONE_SELLING_MIN);
  // 2026-12-30：種類がある商品は、この種類の目安が45日を超える時も隠す（rankDays）
  return q.days === null || q.days === undefined || Number(q.days) > LATE_DAYS_OVER || rankDays(q) > VERDICT_OK_DAYS;
}
// 2026-12-22：後ろへ回すのをやめ、普段は山から外して隠す（ユーザー了承）。「後回し ○枚を見る」を押すと山の先頭に出す。
// 根拠：12/16〜21に手で判定した分のうち、この条件のカードは463枚で仕入れ対象0枚。
// 判定はしないので、シートには未精査のまま残る。読み込み直した時にカートや目安が変わっていれば普通のカードとして出る。
const LATE_SRC = {
  amacari: { cards: "cards",       late: "lateCards",       skip: "skipStack",       total: "totalCount",       btn: "late-btn",        render: () => renderStack() },
  rt:      { cards: "rtCards",     late: "rtLateCards",     skip: "rtSkipStack",     total: "rtTotalCount",     btn: "rt-late-btn",     render: () => renderRtStack() },
  furima:  { cards: "furimaCards", late: "furimaLateCards", skip: "furimaSkipStack", total: "furimaTotalCount", btn: "furima-late-btn", render: () => renderFurimaStack() },
};
const lateOpen = { amacari: false, rt: false, furima: false };
// プランの順に精査している間は、プランに入ったカードを隠さない
function isHiddenLate(card) {
  return isLateCard(card) && !(state.planReview && state.planReview.keys.includes(cardKey(card)));
}
// 読み込んだカードを「普段の山」と「後回し」に分ける。後回しを表示中なら先頭に戻す
function arrangeCards(src) {
  const k = LATE_SRC[src];
  const all = state[k.cards];
  const late = all.filter(isHiddenLate);
  state[k.cards] = all.filter(c => !isHiddenLate(c));
  state[k.total] = state[k.cards].length;
  if (src === "amacari") restorePosition();
  state[k.late] = late;
  if (lateOpen[src]) showLate(src);
}
function showLate(src) {
  const k = LATE_SRC[src];
  state[k.total] += state[k.late].length;
  state[k.cards] = state[k.late].concat(state[k.cards]);
  state[k.late] = [];
}
function toggleLate(src) {
  const k = LATE_SRC[src];
  lateOpen[src] = !lateOpen[src];
  if (lateOpen[src]) {
    showLate(src);
  } else {
    const late = state[k.cards].filter(isHiddenLate);
    state[k.late] = state[k.late].concat(late);
    state[k.cards] = state[k.cards].filter(c => !isHiddenLate(c));
    state[k.skip] = state[k.skip].filter(c => !isHiddenLate(c));
    state[k.total] -= late.length;
  }
  k.render();
}
// 普段の山と隠している後回しの両方（プランの材料・残りの確認に使う）
function poolCards(src) {
  const k = LATE_SRC[src];
  return (state[k.cards] || []).concat(state[k.late] || []);
}
// プランで選ばれたカードが後回しに隠れていたら、山へ出す
function pullFromLate(src, keys) {
  const k = LATE_SRC[src];
  const hit = state[k.late].filter(c => keys.has(cardKey(c)));
  if (!hit.length) return;
  state[k.late] = state[k.late].filter(c => !keys.has(cardKey(c)));
  state[k.cards] = hit.concat(state[k.cards]);
  state[k.total] += hit.length;
}
function updateLateBtn(src) {
  const k = LATE_SRC[src];
  const btn = document.getElementById(k.btn);
  if (!btn) return;
  const n = lateOpen[src] ? state[k.cards].filter(isHiddenLate).length : state[k.late].length;
  if (lateOpen[src] && !n) lateOpen[src] = false; // 全部見終わったら普段の表示に戻す
  btn.classList.toggle("hidden", n === 0);
  btn.textContent = lateOpen[src] ? `後回しを隠す（残${n}枚）` : `後回し ${n}枚を見る`;
}
Object.entries(LATE_SRC).forEach(([src, k]) => {
  const btn = document.getElementById(k.btn);
  if (btn) btn.addEventListener("click", () => toggleLate(src));
});
function emptyNote(src, text) {
  const n = state[LATE_SRC[src].late].length;
  return n ? `${text}（後回し ${n}枚は下のボタンで見られます）` : text;
}
// 進み具合の横に出す残り枚数（例：（優先 残3））
function leftNote(cards, priorityLeft) {
  return priorityLeft ? `（優先 残${priorityLeft}）` : "";
}

// ---------- データ取得 ----------

// 2026-11-24追加：起動直後の読込（GASで数十秒〜1分）を待たずに済むよう、前回読み込んだ
// ARカードを端末に保存しておき、起動時はまずそれを表示→裏で最新を取り直して差し替える。
// 保存カードには判定済みのものが混ざるので、この端末で判定したカード（直近12時間）は除く。
const CARDS_CACHE_KEY = "amacari_cards_cache";
const JUDGED_KEY = "amacari_judged_recent";
const CARDS_CACHE_MAX_MS = 12 * 60 * 60 * 1000;

function cardKey(c) { return `${c.row}|${c.mercari_url || ""}`; }

function readJudgedRecent() {
  try {
    const m = JSON.parse(localStorage.getItem(JUDGED_KEY) || "{}");
    const cutoff = Date.now() - CARDS_CACHE_MAX_MS;
    Object.keys(m).forEach(k => { if (m[k] < cutoff) delete m[k]; });
    return m;
  } catch (e) { return {}; }
}
function markJudgedRecent(card) {
  try {
    const m = readJudgedRecent();
    m[cardKey(card)] = Date.now();
    localStorage.setItem(JUDGED_KEY, JSON.stringify(m));
  } catch (e) {}
}
function withoutJudged(cards) {
  const m = readJudgedRecent();
  return cards.filter(c => !m[cardKey(c)]);
}
function saveCardsCache(cards) {
  try {
    localStorage.setItem(CARDS_CACHE_KEY, JSON.stringify({ at: Date.now(), sort: state.sort, cards }));
  } catch (e) {}
}
function readCardsCache() {
  try {
    const c = JSON.parse(localStorage.getItem(CARDS_CACHE_KEY) || "null");
    if (!c || c.sort !== state.sort || Date.now() - c.at > CARDS_CACHE_MAX_MS) return null;
    return c;
  } catch (e) { return null; }
}

function setCardsRefreshing(on) {
  const base = els.progressLabel.textContent.replace(/ ⟳更新中$/, "");
  els.progressLabel.textContent = on ? base + " ⟳更新中" : base;
}

async function loadCards() {
  const cached = readCardsCache();
  let showingCache = false;
  lateOpen.amacari = false;
  if (cached && cached.cards && cached.cards.length) {
    state.cards = withoutJudged(cached.cards);
    state.skipStack = [];
    arrangeCards("amacari");
    renderStack();
    setCardsRefreshing(true);
    showingCache = true;
  } else {
    els.empty.textContent = "読み込み中…";
    els.empty.style.display = "block";
  }
  try {
    const data = await gasFetch("cards", { sort: state.sort });
    const fresh = data.cards || [];
    allState.failed.delete("amacari");
    saveCardsCache(fresh);
    // スワイプ中・理由選択中に差し替えると操作中のカードが消えるので、終わるまで待つ
    while (document.querySelector(".card.dragging") || !els.modal.classList.contains("hidden")) {
      await new Promise(r => setTimeout(r, 300));
    }
    // 表示中の先頭カードは savePosition() に保存されているので、restorePosition() で同じ位置に戻る
    state.cards = withoutJudged(fresh);
    state.skipStack = [];
    arrangeCards("amacari");
    renderStack();
  } catch (e) {
    allState.failed.add("amacari");
    if (showingCache) {
      setCardsRefreshing(false);
      showToast("最新の読み込みに失敗しました（前回のカードを表示中）", true);
    } else {
      els.empty.textContent = "読み込みに失敗しました。GAS_URLの設定を確認してください。";
    }
  }
}

async function loadArchive() {
  if (els.archiveModeSelect.value === "rejected") {
    return loadRejected();
  }
  if (els.archiveModeSelect.value === "purchased") {
    return loadPurchasedList();
  }
  if (els.archiveModeSelect.value === "watch") {
    return loadWatchList();
  }
  els.autoRejectedList.classList.add("hidden");
  els.archiveList.classList.remove("hidden");
  els.archiveEmpty.textContent = "読み込み中…";
  els.archiveEmpty.style.display = "block";
  els.archiveList.innerHTML = "";
  try {
    const data = await gasFetch("archive");
    // 2026-12-05：72時間たった仕入候補は自動で見送り（売上管理シートとの照合はGAS側で先に済んでいる）
    const items = expireStaleKeeps(data.items || []);
    state.archiveLastItems = items;  // 並び替えの切り替えで読み直さないため
    updatePlanTabBadge();
    renderArchive(items, data.autoMatched || []);
    if ((data.autoMatched || []).length) refreshPendingPurchaseBadge();
  } catch (e) {
    els.archiveEmpty.textContent = "読み込みに失敗しました。";
  }
}

// 2026-11-26追加：仕入候補タブの「様子見中」面。様子見（売れ行き待ち）の出品の一覧と、期限前の解除
async function loadWatchList() {
  els.autoRejectedList.classList.add("hidden");
  els.archiveList.classList.remove("hidden");
  els.archiveEmpty.textContent = "読み込み中…";
  els.archiveEmpty.style.display = "block";
  els.archiveList.innerHTML = "";
  try {
    const data = await gasFetch("watchList");
    renderWatchList(data.items || []);
  } catch (e) {
    els.archiveEmpty.textContent = "読み込みに失敗しました。";
  }
}

function renderWatchList(items) {
  if (!items.length) {
    els.archiveList.innerHTML = "";
    els.archiveEmpty.textContent = "様子見中の商品はありません。";
    els.archiveEmpty.style.display = "block";
    return;
  }
  els.archiveEmpty.style.display = "none";
  const asins = new Set(items.map(i => i.asin).filter(Boolean));
  const rows = items.map(item => {
    const url = item.url || "";
    return `
      <li class="archive-item" data-item-id="${escapeAttr(item.item_id || "")}" data-asin="${escapeAttr(item.asin || "")}">
        ${item.image_url ? `<img class="archive-thumb" src="${escapeAttr(item.image_url)}" alt="">` : `<div class="archive-thumb"></div>`}
        <div class="archive-info">
          <p class="name">${escapeHtml(item.name || "（商品名の記録なし）")}</p>
          <p class="archive-money">
            ${item.price ? `<span class="archive-price">${formatYen(item.price)}</span>` : ""}
            ${item.diff ? `<span class="archive-diff">差益 ${formatYen(item.diff)}</span>` : ""}
            <span class="archive-age">⏸ ${formatWatchUntil(item.until)}まで${item.at ? `（${formatWatchUntil(item.at)}に様子見）` : ""}</span>
          </p>
          <p class="meta">${escapeHtml(item.asin || "")}${item.item_id ? "" : " ／ ASINの優先外しだけ"}</p>
        </div>
        <div class="archive-actions">
          ${url ? `<a class="${marketplaceInfo(url).cls}" href="${escapeAttr(url)}">${marketplaceInfo(url).label}で見る</a>` : ""}
          ${item.asin ? `<a class="link-keepa" href="https://keepa.com/#!product/5-${encodeURIComponent(item.asin)}">Keepa</a>` : ""}
          <button data-action="unwatch">様子見を解除</button>
        </div>
      </li>`;
  });
  els.archiveList.innerHTML = `
    <li class="archive-summary">
      <div class="archive-summary-main">様子見中 <strong>${items.length}件</strong>（${asins.size}商品）</div>
      <div class="archive-summary-sub">解除すると、同じ商品の別出品は次の読み込みから⭐優先に戻ります。解除した出品がまだ出品中で検知から72時間以内なら、ARにも戻ります。</div>
    </li>` + rows.join("");
}

els.archiveList.addEventListener("click", async e => {
  const btn = e.target.closest("button[data-action='unwatch']");
  if (!btn) return;
  e.stopImmediatePropagation();
  const li = btn.closest(".archive-item");
  btn.disabled = true;
  btn.textContent = "解除中…";
  try {
    const res = await gasPost("unwatch", { item_id: li.dataset.itemId, asin: li.dataset.asin });
    const r = await res.json();
    if (!r.ok) throw new Error(r.error || "");
    li.remove();
    showToast("様子見を解除しました。次にARを読み込むと反映されます");
  } catch (err) {
    btn.disabled = false;
    btn.textContent = "様子見を解除";
    showToast("解除に失敗しました", true);
  }
});

// 2026-11-23追加：仕入候補タブの「購入済み」面（後から売上管理シートと突き合わせて見返す用）
const PURCHASED_LIST_SINCE = "2026-11-01";
async function loadPurchasedList() {
  els.autoRejectedList.classList.add("hidden");
  els.archiveList.classList.remove("hidden");
  els.archiveEmpty.textContent = "読み込み中…";
  els.archiveEmpty.style.display = "block";
  els.archiveList.innerHTML = "";
  try {
    const data = await gasFetch("purchasedList");
    // 2026-11-23：11月より前の購入は突き合わせしない（ユーザー判断）。購入日が無いものは検知日で判定
    const since = PURCHASED_LIST_SINCE;
    const items = (data.items || []).filter(i =>
      String(i.purchased_at || i.date || "").slice(0, 10) >= since);
    renderPurchasedList(items);
  } catch (e) {
    els.archiveEmpty.textContent = "読み込みに失敗しました。";
  }
}

// 売上管理シートの記入状況：同じASINの仕入れ日のうち、検知日以降で購入日に一番近いもの
function purchasedSalesMatch(item) {
  const dates = item.sales_dates || [];
  if (!dates.length) return null;
  const detected = String(item.date || "").slice(0, 10).replace(/T.*/, "");
  const target = (item.purchased_at || "").slice(0, 10) || detected;
  const after = dates.filter(d => d.date >= detected);
  const pool = after.length ? after : dates;
  const dist = d => Math.abs(new Date(d.date) - new Date(target));
  return pool.reduce((best, d) => (!best || dist(d) < dist(best) ? d : best), null);
}

// 「シート対象外：サビ」→ "サビ"（印が無ければ null）。印はGAS markSalesExempt_ が理由列に書く
function salesExemptReason(item) {
  const m = String(item.reason || "").match(/^シート対象外(?:：(.*))?$/);
  return m ? (m[1] || "") : null;
}

// 2026-11-25追加：購入済みの訂正（間違えて購入済みにした商品）。
// 「仕入候補に戻す」＝まだ買っていない／「却下にする」＝買わなかった。
// 売上管理シートに自動記録した行は消さないので、記入があれば手で消すよう案内する。
els.archiveList.addEventListener("click", async e => {
  const btn = e.target.closest("button[data-action='unpurchase-candidate'], button[data-action='unpurchase-reject']");
  if (!btn) return;
  e.stopImmediatePropagation();
  const li = btn.closest(".archive-item");
  const item = (state.purchasedListItems || new Map()).get(li.dataset.key);
  if (!item) return;
  const to = btn.dataset.action === "unpurchase-reject" ? "reject" : "candidate";
  const m = purchasedSalesMatch(item);
  const label = to === "reject" ? "却下（買わなかった）" : "仕入候補";
  const sheetNote = m ? `\n\n売上管理シートの ${m.date} の行は自動では消しません。不要なら手で消してください。` : "";
  if (!confirm(`「${String(item.name || "").slice(0, 40)}」を購入済みから${label}に戻しますか？${sheetNote}`)) return;
  li.querySelectorAll("button").forEach(b => { b.disabled = true; });
  try {
    const res = await gasPost("unpurchase", { kind: item.kind || "hits", row: item.row, to });
    const r = await res.json();
    if (r.error) throw new Error(r.error);
    state.purchasedListItems.delete(li.dataset.key);
    renderPurchasedList(Array.from(state.purchasedListItems.values()));
    refreshPendingPurchaseBadge();
    showToast(`${label}に戻しました${m ? "。売上管理シートの行は手で消してください" : ""}`);
  } catch (err) {
    li.querySelectorAll("button").forEach(b => { b.disabled = false; });
    alert(`更新に失敗しました：${err.message}`);
  }
}, true);

// 2026-11-23追加：購入済み面の「シート対象外にする／取り消す」
els.archiveList.addEventListener("click", async e => {
  const btn = e.target.closest("button[data-action='exempt'], button[data-action='unexempt']");
  if (!btn) return;
  e.stopImmediatePropagation();
  const li = btn.closest(".archive-item");
  const item = (state.purchasedListItems || new Map()).get(li.dataset.key);
  if (!item) return;
  let reason = "";
  if (btn.dataset.action === "exempt") {
    const input = prompt("売上管理シートに載せない理由（例：出品規制、サビ・不良）", "");
    if (input === null) return;
    reason = input.trim() || "理由なし";
  }
  btn.disabled = true;
  try {
    const res = await gasPost("markSalesExempt", { kind: item.kind || "hits", row: item.row, reason });
    const r = await res.json();
    if (r.error) throw new Error(r.error);
    item.reason = reason ? `シート対象外：${reason}` : "";
    renderPurchasedList(Array.from(state.purchasedListItems.values()));
  } catch (err) {
    btn.disabled = false;
    alert(`更新に失敗しました：${err.message}`);
  }
}, true);

function renderPurchasedList(items) {
  if (!items.length) {
    els.archiveEmpty.textContent = "11/1以降の購入済みはありません。";
    els.archiveEmpty.style.display = "block";
    return;
  }
  els.archiveEmpty.style.display = "none";
  state.purchasedListItems = new Map(items.map(i => [archiveKey(i), i]));
  const rows = items.map(item => {
    const m = purchasedSalesMatch(item);
    const exempt = salesExemptReason(item);
    const kindLabel = item.kind === "furima" ? "フリマ" : item.kind === "desc" ? "発掘" : "";
    const sales = m
      ? `<span class="sales-ok">✓ 売上管理シート ${shortDateTime(m.date)}${m.qty > 1 ? ` ×${m.qty}` : ""}</span>`
      : exempt != null
        ? `<span class="sales-exempt">シート対象外${exempt ? `：${escapeHtml(exempt)}` : ""}</span>`
        : `<span class="sales-ng">売上管理シートに見当たらない</span>`;
    const bought = item.purchased_at ? `購入 ${shortDateTime(item.purchased_at)}` : `購入日不明（検知 ${shortDateTime(item.date)}）`;
    return `
      <li class="archive-item is-purchased-list" data-key="${escapeAttr(archiveKey(item))}">
        ${item.image_url ? `<img class="archive-thumb" src="${escapeAttr(item.image_url)}" alt="">` : `<div class="archive-thumb"></div>`}
        <div class="archive-info">
          <p class="name">${kindLabel ? `<span class="archive-kind">${kindLabel}</span> ` : ""}${escapeHtml(item.name)}</p>
          <p class="archive-money">
            <span class="archive-price">${formatYen(item.mercari_price)}</span>
            <span class="archive-diff">差益 ${formatYen(item.diff)}</span>
            <span class="archive-age">${bought}</span>
          </p>
          <p class="meta">${escapeHtml(item.asin)} ／ ${sales}${item.reason === "売上管理シートで確認" ? "（自動で購入済み）" : ""}</p>
        </div>
        <div class="archive-actions">
          <a class="${marketplaceInfo(item.mercari_url).cls}" href="${escapeAttr(item.mercari_url)}">${marketplaceInfo(item.mercari_url).label}で見る</a>
          <a class="link-keepa" href="https://keepa.com/#!product/5-${encodeURIComponent(item.asin)}">Keepa</a>
          ${m ? "" : exempt != null
            ? `<button data-action="unexempt">対象外を取り消す</button>`
            : `<button data-action="exempt">シート対象外にする</button>`}
          <button data-action="unpurchase-candidate">仕入候補に戻す</button>
          <button data-action="unpurchase-reject">却下にする</button>
        </div>
      </li>`;
  });
  const missing = items.filter(i => !purchasedSalesMatch(i) && salesExemptReason(i) == null).length;
  const summary = `
    <li class="archive-summary">
      <div class="archive-summary-main">購入済み <strong>${items.length}件</strong>（11/1以降・購入日の新しい順）</div>
      <div class="archive-summary-sub">売上管理シートに見当たらない ${missing}件${missing ? "（シートへの記入漏れか、ASIN違いの可能性。載せない商品は「シート対象外にする」）" : ""}</div>
    </li>`;
  els.archiveList.innerHTML = summary + rows.join("");
}

async function loadRejected() {
  els.archiveList.classList.add("hidden");
  els.autoRejectedList.classList.remove("hidden");
  els.archiveEmpty.textContent = "読み込み中…";
  els.archiveEmpty.style.display = "block";
  els.autoRejectedList.innerHTML = "";
  try {
    const data = await gasFetch("rejected");
    renderRejected(data.items || []);
  } catch (e) {
    els.archiveEmpty.textContent = "読み込みに失敗しました。";
  }
}

// 2026-11-04追加：furima_hitsに複数アカウント（プレミアム用・サルベージリピート用等）が
// 混在するようになったため、「アカウント」列でFRタブを絞り込めるようにする。
// シートに実在するアカウント値はgasFetchの都度サーバーから返してもらい、
// プルダウンに動的に反映する（A/B/C等、どの値を使うかはTampermonkey側の運用次第のため）。
function renderFurimaAccountOptions(accounts) {
  const sel = els.furimaAccountSelect;
  const current = sel.value;
  const existing = new Set(Array.from(sel.options).map(o => o.value));
  accounts.forEach(a => {
    if (existing.has(a)) return;
    const opt = document.createElement("option");
    opt.value = a;
    opt.textContent = a;
    sel.appendChild(opt);
  });
  if (Array.from(sel.options).some(o => o.value === current)) {
    sel.value = current;
  }
}

async function loadFurimaCards() {
  els.furimaEmpty.textContent = "読み込み中…";
  els.furimaEmpty.style.display = "block";
  try {
    const data = await gasFetch("furimaCards", { account: state.furimaAccount || "" });
    state.furimaCards = data.cards || [];
    allState.failed.delete("furima");
    lateOpen.furima = false;
    renderFurimaAccountOptions(data.accounts || []);
    state.furimaSkipStack = [];
    arrangeCards("furima");
    renderFurimaStack();
  } catch (e) {
    allState.failed.add("furima");
    els.furimaEmpty.textContent = "読み込みに失敗しました。GAS_URLの設定を確認してください。";
  }
}

async function loadDescCards() {
  els.descEmpty.textContent = "読み込み中…";
  els.descEmpty.style.display = "block";
  try {
    const data = await gasFetch("descCards");
    state.descCards = data.cards || [];
    state.descSkipStack = [];
    state.descTotalCount = state.descCards.length;
    renderDescStack();
  } catch (e) {
    els.descEmpty.textContent = "読み込みに失敗しました。";
  }
}

async function loadRtCards() {
  els.rtEmpty.textContent = "読み込み中…";
  els.rtEmpty.style.display = "block";
  try {
    const data = await gasFetch("rtCards");
    state.rtCards = data.cards || [];
    allState.failed.delete("rt");
    lateOpen.rt = false;
    state.rtSkipStack = [];
    arrangeCards("rt");
    renderRtStack();
  } catch (e) {
    allState.failed.add("rt");
    els.rtEmpty.textContent = "読み込みに失敗しました。";
  }
}

async function loadRsCards() {
  els.rsEmpty.textContent = "読み込み中…";
  els.rsEmpty.style.display = "block";
  try {
    const data = await gasFetch("rsCards");
    state.rsCards = data.cards || [];
    state.rsSkipStack = [];
    state.rsTotalCount = state.rsCards.length;
    renderRsStack();
  } catch (e) {
    els.rsEmpty.textContent = "読み込みに失敗しました。";
  }
}

function renderDescStack() {
  els.descStack.querySelectorAll(".card").forEach(c => c.remove());
  const done = Math.max(state.descTotalCount - state.descCards.length, 0);
  els.descProgressLabel.textContent = `${done} / ${state.descTotalCount}`;
  if (state.descCards.length === 0) {
    els.descEmpty.textContent = "判定待ちの商品はありません。";
    els.descEmpty.style.display = "block";
    return;
  }
  els.descEmpty.style.display = "none";
  const visible = state.descCards.slice(0, 3).reverse();
  visible.forEach((card, i) => {
    const el = buildCardEl(card);
    hydrateItemPhotos(el);
    const depthFromTop = visible.length - 1 - i;
    el.style.zIndex = String(100 - depthFromTop);
    el.style.transform = `scale(${1 - depthFromTop * 0.04}) translateY(${depthFromTop * 10}px)`;
    if (depthFromTop === 0) attachSwipe(el, card, "desc");
    els.descStack.appendChild(el);
  });
}

function renderRtStack() {
  refreshAllIfVisible();
  els.rtStack.querySelectorAll(".card").forEach(c => c.remove());
  const done = Math.max(state.rtTotalCount - state.rtCards.length, 0);
  // 2026-11-20追加：RTタブにも優先精査（Code.gs getRtCards）
  const priorityLeft = state.rtCards.filter(c => c.priority).length;
  els.rtProgressLabel.textContent = `${done} / ${state.rtTotalCount}` + leftNote(state.rtCards, priorityLeft);
  updatePriorityBadge(priorityLeft, "rt-priority-badge", false);
  updatePriorityJumpBtn("rt-priority-jump-btn", state.rtCards, priorityLeft);
  updateLateBtn("rt");
  if (state.rtCards.length === 0) {
    els.rtEmpty.textContent = emptyNote("rt", "判定待ちの商品はありません。");
    els.rtEmpty.style.display = "block";
    return;
  }
  els.rtEmpty.style.display = "none";
  const visible = state.rtCards.slice(0, 3).reverse();
  visible.forEach((card, i) => {
    const el = buildCardEl(card);
    hydrateItemPhotos(el);
    const depthFromTop = visible.length - 1 - i;
    el.style.zIndex = String(100 - depthFromTop);
    el.style.transform = `scale(${1 - depthFromTop * 0.04}) translateY(${depthFromTop * 10}px)`;
    if (depthFromTop === 0) attachSwipe(el, card, "rt");
    els.rtStack.appendChild(el);
  });
}

function renderRsStack() {
  els.rsStack.querySelectorAll(".card").forEach(c => c.remove());
  const done = Math.max(state.rsTotalCount - state.rsCards.length, 0);
  els.rsProgressLabel.textContent = `${done} / ${state.rsTotalCount}`;
  if (state.rsCards.length === 0) {
    els.rsEmpty.textContent = "判定待ちの商品はありません。";
    els.rsEmpty.style.display = "block";
    return;
  }
  els.rsEmpty.style.display = "none";
  const visible = state.rsCards.slice(0, 3).reverse();
  visible.forEach((card, i) => {
    const el = buildCardEl(card);
    hydrateItemPhotos(el);
    const depthFromTop = visible.length - 1 - i;
    el.style.zIndex = String(100 - depthFromTop);
    el.style.transform = `scale(${1 - depthFromTop * 0.04}) translateY(${depthFromTop * 10}px)`;
    if (depthFromTop === 0) attachSwipe(el, card, "rs");
    els.rsStack.appendChild(el);
  });
}

// ---------- カードのレンダリング ----------

function renderStack() {
  refreshAllIfVisible();
  els.stack.querySelectorAll(".card").forEach(c => c.remove());

  const done = Math.max(state.totalCount - state.cards.length, 0);
  // 2026-11-20追加：優先精査カードの残り件数も併記する
  const priorityLeft = state.cards.filter(c => c.priority).length;
  els.progressLabel.textContent = `${done} / ${state.totalCount}` + leftNote(state.cards, priorityLeft);
  updatePriorityBadge(priorityLeft);
  updatePriorityJumpBtn("priority-jump-btn", state.cards, priorityLeft);
  updateLateBtn("amacari");

  if (state.cards.length === 0) {
    els.empty.textContent = emptyNote("amacari", "判定待ちの商品はありません。お疲れさまでした。");
    els.empty.style.display = "block";
    return;
  }
  els.empty.style.display = "none";

  // 上位3枚だけDOMに積む（下にいくほど後ろ）
  const visible = state.cards.slice(0, 3).reverse();
  visible.forEach((card, i) => {
    const el = buildCardEl(card);
    hydrateItemPhotos(el);
    const depthFromTop = visible.length - 1 - i;
    el.style.zIndex = String(100 - depthFromTop);
    el.style.transform = `scale(${1 - depthFromTop * 0.04}) translateY(${depthFromTop * 10}px)`;
    if (depthFromTop === 0) attachSwipe(el, card);
    els.stack.appendChild(el);
  });

  savePosition();
}

// 2026-11-21追加：クイックショップの「過去の販売数」（QS販売数係→qs_salesシート→Code.gs
// attachQsSales_でcard.qs）。モノトレを開かずに売れ行きを判断できるようにする。
// 色：月間平均2個未満=赤（売れてない）／5個以上=緑（よく売れる）／その間=黄。
const QS_RED_BELOW_ = 2;
const QS_GREEN_FROM_ = 5;
function formatQsLine(card) {
  const q = card.qs;
  if (!q) return `<div class="qs-line qs-none">📦 販売数：取得中</div>`;
  if (q.status !== "ok" || q.avg === null || q.avg === undefined) {
    return `<div class="qs-line qs-none">📦 販売数：クイックショップ表示なし${variationHtml(q)}</div>`;
  }
  const avg = Number(q.avg);
  const cls = avg < QS_RED_BELOW_ ? "qs-red" : avg >= QS_GREEN_FROM_ ? "qs-green" : "qs-mid";
  const recent = (q.m1 !== null && q.m1 !== undefined) ? `（直近1か月 ${q.m1}）` : "";
  // 2026-11-22：FBA出品者数・Amazon本体の有無と「売れる目安日数」（Code.gs turnoverDays_）も出す。
  // カートを取り合う実質のライバルはFBA出品者とAmazon本体なので、目安はそれで計算している。
  let sellers = "";
  if (q.new_sellers !== null && q.new_sellers !== undefined) {
    const fba = (q.fba_sellers !== null && q.fba_sellers !== undefined)
      ? `（FBA ${q.fba_sellers}人${q.amazon_seller ? "・Amazon本体あり" : ""}）` : "";
    sellers = `／新品${q.new_sellers}人${fba}`;
  }
  // 2026-12-14：月平均はもともと新品の数字（クイックショップの表の1列目）。中古（2列目）が取れていれば並べる
  const used = (q.used_avg !== null && q.used_avg !== undefined) ? `／中古 月${q.used_avg}個` : "";
  const days = (q.days !== null && q.days !== undefined) ? `<br>⏱ 売れる目安 <b>約${q.days}日</b>${Number(q.v_total) > 1 && Number(q.v_live) > 1 ? "（全種類の合計）" : ""}` : "";
  // 2026-12-06：カート価格の差益は「買う／見送る」バッジ（buyVerdict）にまとめたので、ここでは出さない（1画面に収めるため）
  // 2026-12-14：大型（販売数係が記録したFBA手数料が550円以上・Code.gs attachQsSales_ の q.large）は
  //   納品代行の外注費330＋送料700円がかかる（標準は71円）。差益が薄い大型を避ける目安。
  const large = q.large ? `<br><span class="qs-large">🚚 大型：FBA手数料${formatYen(q.fba_fee)}＋納品代行${formatYen(PLAN_OUTSOURCE_FEE_LARGE)}（標準は71円）</span>` : "";
  return `<div class="qs-line ${cls}">📦 新品 月平均 <b>${avg}</b>個${recent}${used}${sellers}${days}${variationHtml(q)}${buyboxHtml(q)}${large}</div>`;
}

// 2026-12-21：バリエーションの判断材料（qs_sales S〜Z列）。月平均・売れる目安・S〜Dランクは色・サイズ全部の合計なので、
// ①出品中の種類数で等分した時の目安 ②この種類の新品出品者の集まり具合 ③Amazonの「過去1か月で○点以上購入」（この種類だけ）
// ④自分の販売実績 を添える。
// 2026-12-30：ランク・ROIの合格・後回し・全部タブの裏・プランも「この種類の目安」で計算する（rankDays）。ユーザー「判定が甘い・種類が多いのに売れると出る」。
//   根拠（12/22〜29の手動判定385個）：「この種類は△」の93個のうち85個は合計の目安だと45日以内（＝ランクは良く見える）で、仕入れは0個。
//   Code.gs の自動却下・高回転薄利の帯は合計の目安のまま。
const VAR_OK_DAYS = 45; // 買いの上限日数（VERDICT と同じ考え）
const VAR_REVIEW_MIN = 5; // 掲載レビューがこの件数以上あって、この種類が0件なら「売れ筋ではなさそう」
// 2026-12-23：ぱっと見で分かるように、答え1行（この種類は売れるか）＋根拠1行（小さく）にまとめた（ユーザー：材料が並ぶだけで読み込まないと分からない）。
// この種類の月の販売数は、いちばん直接の材料から推定：Amazonの購入表示（この種類だけ・下限）→ 掲載レビューの割合 → 等分（厳しめ）。
// 自分が2個以上売った実績があれば、その日数を目安に使う。◎＝目安30日以内・○＝45日以内・△＝それより遅い。
// この種類の月の販売数と目安日数の推定。バリエーションが無ければ null
function varEstimate(q) {
  const has = v => v !== null && v !== undefined && v !== "";
  if (!q || !(Number(q.v_total) > 1)) return null;
  const rivals = has(q.fba_sellers) ? Number(q.fba_sellers) + (q.amazon_seller ? 1 : 0)
    : (has(q.new_sellers) ? Number(q.new_sellers) : null);
  const daysFor = perMonth => (rivals === null || !(perMonth > 0)) ? null : Math.max(1, Math.round(30 * (rivals + 1) / perMonth));
  const live = Number(q.v_live), avg = Number(q.avg);
  const n = Number(q.rv_n), me = Number(q.rv_self), bought = Number(q.bought);
  let est = null, basis = "", estText = "", even = false, own = false;
  if (live === 1 && avg > 0) { est = avg; basis = "新品はこの種類だけ"; }
  else if (bought > 0) { est = bought; basis = "Amazonの購入表示"; estText = `月${bought.toLocaleString()}個以上`; }
  else if (n > 0 && me > 0 && me < n && avg > 0) { est = avg * me / n; basis = "レビューの割合"; }
  else if (live > 1 && avg > 0) { est = avg / live; basis = "等分しただけ"; even = true; }
  let days = daysFor(est);
  if (Number(q.own_n) >= 2 && has(q.own_days)) { days = Number(q.own_days); basis = `自分は${q.own_n}個売って中央${q.own_days}日`; estText = "-"; even = false; own = true; }
  // レビューが付いているのに、この種類には1件も無い（等分しか材料が無い時だけ見る）
  const noReview = even && n >= VAR_REVIEW_MIN && me === 0;
  return { est, basis, estText, days, even, own, noReview };
}
// ランク等に使う売れる目安。種類がある商品は、合計の目安とこの種類の目安の遅い方。
// 自分の実績の日数は仕入れ日からなので、納品までの日数（recoveryCalc が別に足す）を引く
function rankDays(q) {
  if (!q || q.days === null || q.days === undefined || q.days === "") return null;
  const all = Number(q.days);
  if (!Number.isFinite(all)) return null;
  const v = varEstimate(q);
  if (!v || v.days === null || !Number.isFinite(v.days)) return all;
  return Math.max(all, v.own ? v.days - RECOVERY_LEAD_DAYS : v.days);
}
// ランクの説明に添える：合計より遅い「この種類」の目安で計算した時だけ
function rankDaysNote(q) {
  const d = rankDays(q);
  return d !== null && d > Number(q.days) ? `この種類の目安${d > 365 ? "1年超" : d + "日"}で計算（全種類の合計なら${q.days}日）` : "";
}
function variationHtml(q) {
  const v = varEstimate(q);
  if (!v) return "";
  const has = x => x !== null && x !== undefined && x !== "";
  const fmtN = x => x >= 10 ? String(Math.round(x)) : x.toFixed(1).replace(/\.0$/, "");
  const fmtD = d => d > 365 ? "1年超" : `${d}日`;
  const total = Number(q.v_total), live = Number(q.v_live), avg = Number(q.avg);
  const n = Number(q.rv_n), me = Number(q.rv_self), bought = Number(q.bought);
  const { est, basis, estText, days } = v;

  let mark = "？", cls = "", word = "判断材料なし";
  if (days !== null) {
    if (days > VAR_OK_DAYS) { mark = "△"; cls = "bb-bad"; word = "遅い"; }
    else if (v.noReview) { mark = "△"; cls = "bb-bad"; word = "売れ筋ではなさそう（レビュー0件）"; }
    else if (v.even) { mark = "○"; cls = ""; word = "売れ筋か不明"; } // 等分は、この種類が売れている証拠ではないので◎にしない
    else if (days <= 30) { mark = "◎"; cls = "bb-good"; word = "売れる"; }
    else { mark = "○"; cls = ""; word = "ふつう"; }
  }
  const head = `🎨 ${total}種類中この種類：<span class="${cls}"><b>${mark} ${word}</b>`
    + (estText === "-" ? "" : estText ? `・${estText}` : est !== null ? `・月約${fmtN(est)}個` : "") + (days !== null ? `・目安${fmtD(days)}` : "") + `</span>`
    + (basis ? `<span class="var-basis">（${basis}）</span>` : "");

  // 根拠（小さく1行）
  const det = [];
  if (live > 1 && avg > 0) det.push(`等分 月${fmtN(avg / live)}個`);
  if (live > 1 && has(q.v_mine) && Number(q.v_all) > 0) det.push(`出品者 この種類${q.v_mine}人/全${q.v_all}人`);
  if (has(q.bought)) det.push(bought > 0 ? `購入表示 ${bought.toLocaleString()}点以上` : "購入表示なし");
  if (n > 0) det.push(`レビュー${n}件中${me}件${q.rv_last ? `(最新${q.rv_last})` : ""}`);
  if (Number(q.own_n) > 0) det.push(`自分 ${q.own_n}個販売${has(q.own_days) ? `・中央${q.own_days}日` : ""}`);
  return `<br>${head}` + (det.length ? `<br><span class="var-detail">${det.join("｜")}</span>` : "");
}

// 2026-12-03：カート価格で計算した差益。カードの差益はヒット時のAmazon価格（list.json）で出しているので、
// 今カートを取っている出品の価格で売った場合の差益も出す（実際の利益は想定の約7割だったズレを仕入れ前に減らす）。
// FBA手数料＝Amazon価格−損益分岐点(pmax)。カート価格が無い・カートなしの時は出さない。
const CART_PROFIT_WARN_RATIO = 0.8; // カート価格の差益がカードの差益のこれ未満なら赤で注意
// 2026-12-10：販売数係が調べてから72時間を過ぎたカート価格は使わない（Code.gs CART_LOSS_MAX_AGE_H_ と同じ）。
// B091GHSF9H：12/6のカート5,960円のまま、12/10検知（カート約7,100円に戻っていた）のカードが「迷ったら見送り・利益797円」になっていた。
const CART_PRICE_MAX_AGE_H = 72;
function qsAtMs(q) {
  if (!q || !q.at) return null;
  const t = new Date(String(q.at).slice(0, 16).replace(" ", "T") + ":00+09:00").getTime();
  return t > 0 ? t : null;
}
function cartPriceFresh(q) {
  const t = qsAtMs(q);
  return t != null && Date.now() - t <= CART_PRICE_MAX_AGE_H * 3600 * 1000;
}
// 2026-12-17：セット品（server.pyが商品名の先頭に付ける【n個セット】）の個数。pmax・Amazon価格は1個分なので、
// 仕入れ値も1個あたりに直して比べる（合計額のまま比べて、良いセット品が「D 見送り」になっていた）。
// フリマのカードには印が付かない（出品者が書いた【2個セット】を拾わないよう、hits由来だけを見る）。
function setQty(card) {
  if (!card || card.kind === "furima" || card._noSet) return 1;
  const m = String(card.name || "").match(/^【(\d+)個セット】/);
  return m ? Math.max(1, Number(m[1])) : 1;
}
function unitPrice(card) { return Number(card.mercari_price) / setQty(card); }
function setNoteHtml(card) {
  const n = setQty(card);
  return n > 1 ? `<div class="set-note">📦 ${n}個セット：1個 ${formatYen(Math.round(unitPrice(card)))} で計算（利益・ランクは1個あたり）。Amazon側が1個売りか確認</div>` : "";
}
function cartProfit(card) {
  const q = card.qs;
  if (!q || !(Number(q.buybox_price) > 0) || !cartPriceFresh(q)) return null;
  const amazon = Number(card.amazon_price), pmax = Number(card.pmax), price = unitPrice(card);
  if (!(amazon > 0) || !Number.isFinite(pmax) || !Number.isFinite(price)) return null;
  const fee = amazon - pmax;
  return Math.round(Number(q.buybox_price) - fee - price);
}
function cartProfitHtml(card) {
  const cp = cartProfit(card);
  if (cp == null) return "";
  const base = Number(card.pmax) - unitPrice(card);
  if (Math.abs(cp - base) < 100) return ""; // ほぼ同じなら出さない
  const bad = cp < PLAN_MIN_PROFIT || cp < base * CART_PROFIT_WARN_RATIO;
  return `<br><span class="${bad ? "bb-bad" : "bb-good"}">💴 カート価格だと差益 ${formatYen(cp)}${cp < base ? `（${formatYen(base - cp)}少ない）` : ""}</span>`;
}

// 2026-12-03：カートを取っている出品の種類（qs_sales.py の N・O列）。ユーザーの考え：
// 本体がいてもカートを取っていなければ商機／カートなしは出品しても売れにくい／自己発送がカートならFBAの自分は挑める。
// 販売数係が調べた瞬間の状態なので、精査時と違うこともある。
const CART_NONE_SELLING_MIN = 3; // カートなしでも新品が月この個数以上売れていれば「品切れぎみ」と出す
function buyboxHtml(q) {
  const bb = q.buybox;
  if (!bb) return "";
  let price = (q.buybox_price !== null && q.buybox_price !== undefined && q.buybox_price > 0)
    ? ` ¥${Number(q.buybox_price).toLocaleString()}` : "";
  // 72時間を過ぎたカート価格は判定に使わないので、いつの値かを添える（灰色）
  if (price && !cartPriceFresh(q)) {
    const t = qsAtMs(q);
    if (t != null) {
      const d = new Date(t + 9 * 3600 * 1000);
      price += `<small style="color:#888">（${d.getUTCMonth() + 1}/${d.getUTCDate()}時点・古いので判定に使わず）</small>`;
    }
  }
  let note = "", cls = "";
  if (bb === "Amazon本体") { note = "（本体がカート）"; cls = "bb-bad"; }
  // 2026-12-14：新品が売れているのにカートなし＝手ごろな新品の出品が無い（品切れぎみ）こともある
  //   （B0167QVAUE ICF-P36：新品は自己発送2人の26,800円だけ、新品は月9〜13個・その値段で売れていた）
  else if (bb === "なし" && Number(q.avg) >= CART_NONE_SELLING_MIN) return `<br><span class="bb-scarce">🔍 品切れぎみ（新品は売れているのにカートが無い。売れる値段はモノトレで確認）</span>`;
  else if (bb === "なし") { note = "（出しても売れにくい）"; cls = "bb-bad"; }
  else if (bb === "自己発送") { note = "（FBAなら挑める）"; cls = "bb-good"; }
  else if (bb === "FBA" && q.amazon_seller) { note = "（本体はカート外）"; cls = "bb-good"; }
  const label = bb === "なし" ? "カートなし" : `カート：${bb}`;
  return `<br><span class="${cls}">🛒 ${label}${price}${note}</span>`;
}

// 2026-12-03：プランから外す「Amazon本体」判定。カートの持ち主が分かれば本体がカートを取っている時だけ。
// 持ち主が未取得（12/3より前の行）の時は、従来通り本体が出品しているだけで外す。
function planAmazonBlocks(q) {
  if (!q) return false;
  if (q.buybox) return q.buybox === "Amazon本体";
  return !!q.amazon_seller;
}

// 2026-11-21追加：上スワイプ（後回し）で優先カードを通り過ぎた時に、残っている
// 優先カードを一度に先頭へ戻すボタン。優先カードが残っていて先頭が優先でない時だけ出す。
function updatePriorityJumpBtn(btnId, cards, priorityLeft) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  const show = priorityLeft > 0 && cards.length > 0 && !cards[0].priority;
  btn.classList.toggle("hidden", !show);
  if (show) btn.textContent = `⭐ 優先カードに戻る（残${priorityLeft}）`;
}

function jumpToPriority(source) {
  const isRt = source === "rt";
  const cardsKey = isRt ? "rtCards" : "cards";
  const skipKey  = isRt ? "rtSkipStack" : "skipStack";
  const cards = state[cardsKey];
  // 優先カードを今の並び順のまま先頭へ（通常カード同士の順番も保つ）
  state[cardsKey] = cards.filter(c => c.priority).concat(cards.filter(c => !c.priority));
  // 先頭に戻した優先カードは後回しスタックからも外す（下スワイプで二重に呼ばれないように）
  state[skipKey] = state[skipKey].filter(c => !c.priority);
  if (isRt) renderRtStack(); else renderStack();
}

// 2026-11-20追加：ARタブに優先精査の残り件数バッジを出す。ホーム画面に追加した
// PWAで対応端末なら、アプリアイコンにも同じ件数を出す（非対応なら何もしない）。
// 2026-11-20：RTタブ用にバッジIDを指定できるようにした。アプリアイコンの数字はARのみ。
function updatePriorityBadge(count, badgeId = "ar-priority-badge", setAppIcon = true) {
  const badge = document.getElementById(badgeId);
  if (badge) {
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.classList.toggle("hidden", count === 0);
  }
  if (!setAppIcon) return;
  try {
    if (count > 0 && navigator.setAppBadge) navigator.setAppBadge(count).catch(() => {});
    else if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
  } catch (_) {}
}

function pastJudgmentClass(judgment) {
  if (judgment === "却下") return "reject";
  if (judgment === "購入済み") return "purchased";
  return "target"; // 仕入れ対象
}

function formatPastJudgment(card) {
  if (!card.past_judgment) return "";
  const reasonText = card.past_reason ? `（${escapeHtml(card.past_reason)}）` : "";
  return `<div class="past-judgment-badge past-judgment-${pastJudgmentClass(card.past_judgment)}">⚠ 過去に「${escapeHtml(card.past_judgment)}」と判定済み${reasonText}</div>`;
}

// 2026-11-19：インデックスプリント表示。メルカリの写真は
//   https://static.mercdn.net/item/detail/orig/photos/m{ID}_{N}.jpg
// で2枚目以降も取れる（thumb/系URLは_1しか無い）。シートには1枚目のURLしか
// 保存していないので、商品IDを抜き出して_1〜_MAXを並べ、存在しない番号は
// 403になったタイルをonerrorで消す。ラクマ/ヤフーはURLから他の写真を割り出せない
// ため従来どおり1枚表示。
const INDEX_PRINT_MAX = 8;

function mercariPhotoId(url) {
  const m = /static\.mercdn\.net\/.*\/(m\d+)_\d+\.jpg/.exec(url || "");
  return m ? m[1] : null;
}

// 縮小タイル1枚分。wsrv.nlで200px・webp・画質60に縮小し、失敗時は元画像直リンク→それも失敗ならタイル削除
// ヤフー系画像(auctions.c.yimg.jp)はwsrvが404を返すため、Yahoo自身の縮小プロキシ
// auc-pctr.c.yimg.jp（200px指定で約8KB）を使う。
function photoTileHtml(full) {
  let small;
  const yahooPath = /auctions\.c\.yimg\.jp\/(images\.auctions\.yahoo\.co\.jp\/[^?]+)/.exec(full);
  if (yahooPath) {
    full  = `https://auctions.c.yimg.jp/${yahooPath[1]}`;
    small = `https://auc-pctr.c.yimg.jp/i/auctions.c.yimg.jp/${yahooPath[1]}?w=320&h=320`;
  } else {
    small = `https://wsrv.nl/?url=${encodeURIComponent(full)}&w=320&h=320&fit=cover&output=webp&q=60`;
  }
  return `<img class="thumb-tile" src="${escapeAttr(small)}" data-full="${escapeAttr(full)}" data-fb="${escapeAttr(full)}" alt="" draggable="false" onerror="if(this.dataset.fb){this.src=this.dataset.fb;this.dataset.fb='';}else{this.remove();}">`;
}

// 2026-11-19：PayPayフリマ・ラクマは画像URLから他の写真を導出できないため、
// GAS（action=itemPhotos）に商品ページを読ませて写真URL一覧をもらう。
// 返ってくるまでは1枚目だけ表示し、2枚以上取れたらグリッドを差し替える。
// GAS未デプロイ・取得失敗時は1枚表示のまま。
const OTHER_PLATFORM_PHOTO_RE = /paypayfleamarket\.yahoo\.co\.jp\/item\/|item\.fril\.jp\//;
const photoListCache = new Map();

function hydrateItemPhotos(el) {
  const grid = el.querySelector(".card-thumb-grid[data-item-url]");
  if (!grid) return;
  const url = grid.dataset.itemUrl;
  if (!photoListCache.has(url)) {
    photoListCache.set(url,
      fetch(`${GAS_URL}?action=itemPhotos&url=${encodeURIComponent(url)}`)
        .then(r => r.json())
        .then(d => Array.isArray(d.images) ? d.images : [])
        .catch(() => []));
  }
  photoListCache.get(url).then(images => {
    if (images.length < 2 || !grid.isConnected) return;
    grid.innerHTML = images.slice(0, INDEX_PRINT_MAX).map(photoTileHtml).join("");
  });
}

function buildThumbHtml(imageUrl, itemUrl) {
  if (!imageUrl) return `<div class="card-thumb"></div>`;
  const id = mercariPhotoId(imageUrl);
  if (!id) {
    if (itemUrl && OTHER_PLATFORM_PHOTO_RE.test(itemUrl)) {
      return `<div class="card-thumb-grid" data-item-url="${escapeAttr(itemUrl)}">${photoTileHtml(imageUrl)}</div>`;
    }
    return `<img class="card-thumb" src="${escapeAttr(imageUrl)}" alt="">`;
  }
  const tiles = [];
  // webp版（item/detail/webp/photos/…）はorig(JPEG)より3〜5割軽い（2026-11-19実測）
  // 2026-11-19追記：「視認できればいい」ので画像縮小プロキシwsrv.nlで200px・webp・
  // 画質60に落とす（1枚3〜6KB、webp直より約1/10）。存在しない番号はwsrvが404を返す。
  // wsrvが落ちている時はwebp直リンクにフォールバックし、それも失敗したらタイルを消す。
  // 拡大表示（タップ）は元のwebpを使う。
  for (let n = 1; n <= INDEX_PRINT_MAX; n++) {
    tiles.push(photoTileHtml(`https://static.mercdn.net/item/detail/webp/photos/${id}_${n}.jpg`));
  }
  return `<div class="card-thumb-grid">${tiles.join("")}</div>`;
}

// 2026-12-08：写真の拡大表示をギャラリーに（ユーザー：1枚ずつ開くのは非効率）。
// 開いたら横スワイプで同じ出品の他の写真へ（scroll-snap＝端末そのままの滑らかなスワイプ）、
// 閉じるのは × ボタンか縦スワイプ。写真のタップでは閉じない（横スワイプの途中で閉じないように）。
function openPhotoViewer(srcs, startIdx) {
  if (!Array.isArray(srcs)) srcs = [srcs];
  startIdx = Math.max(0, Math.min(startIdx || 0, srcs.length - 1));
  let ov = document.getElementById("photo-viewer");
  if (!ov) {
    ov = document.createElement("div");
    ov.id = "photo-viewer";
    ov.innerHTML = `<div class="pv-track"></div><div class="pv-count"></div><button type="button" class="pv-close" aria-label="閉じる">×</button>`;
    document.body.appendChild(ov);
    const track = ov.querySelector(".pv-track");
    const count = ov.querySelector(".pv-count");
    const close = () => { ov.classList.remove("open"); track.innerHTML = ""; };
    ov.querySelector(".pv-close").addEventListener("click", e => { e.stopPropagation(); close(); });
    track.addEventListener("scroll", () => {
      const n = track.children.length;
      if (n) count.textContent = `${Math.round(track.scrollLeft / track.clientWidth) + 1} / ${n}`;
    }, { passive: true });
    // 縦スワイプ（上下どちらでも80px以上・縦の動きが横より大きい）で閉じる
    let sx = 0, sy = 0;
    ov.addEventListener("touchstart", e => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
    ov.addEventListener("touchend", e => {
      const t = e.changedTouches[0];
      const dx = t.clientX - sx, dy = t.clientY - sy;
      if (Math.abs(dy) > 80 && Math.abs(dy) > Math.abs(dx) * 1.5) close();
    }, { passive: true });
    ov._close = close;
  }
  const track = ov.querySelector(".pv-track");
  track.innerHTML = srcs.map(s => `<div class="pv-slide"><img src="${escapeAttr(s)}" alt="" draggable="false"></div>`).join("");
  ov.querySelector(".pv-count").textContent = srcs.length > 1 ? `${startIdx + 1} / ${srcs.length}` : "";
  ov.classList.add("open");
  track.scrollLeft = track.clientWidth * startIdx;
}

// カード内の写真タイルから、その出品の写真一覧（拡大用URL）と押した写真の番号を作る
function openPhotoViewerFromTile(tile) {
  const grid = tile.closest(".card-thumb-grid");
  const tiles = grid ? [...grid.querySelectorAll(".thumb-tile")] : [tile];
  openPhotoViewer(tiles.map(t => t.dataset.full || t.src), Math.max(0, tiles.indexOf(tile)));
}

function buildCardEl(card) {
  const el = document.createElement("div");
  const isHot = Number(card.real_margin) >= 50;
  // 2026-09-11追加：server.py側のfind_matches()が付与する[お宝]タグ（ランク5万位
  // 以内かつ差益3000円以上、またはランク不明でも利益率40%以上かつ差益6000円以上）
  // を検出して専用バッジを表示する。RTタブの通知が多すぎて慣れが生じ、本当に
  // 良い商品を見逃していた問題への対応（Discord通知の絞り込みと同じ基準）。
  const isTreasure = (card.name || "").includes("[お宝]");
  // 2026-12-03：「プランの順に精査する」で並べたカードは青で特別扱い（ユーザー：普段と同じ画面だと特別感がなく、しっかり見る気持ちになりにくい）
  const planPos = planReviewPos(card);
  el.className = [
    "card",
    planPos >= 0 ? "card--plan" : "",
    isTreasure ? "card--treasure" : "",
    isHot ? "card--hot" : "",
    // 2026-11-21：優先精査カードが通常カードと見分けにくい（小さなラベルだけだった）
    // というユーザー指摘で、カード最上部の帯＋枠色＋背景色で一目で分かるようにした。
    card.priority ? "card--priority" : "",
    // 2026-11-22：高回転・薄利（Code.gs applyTurnoverRules_）は緑で区別（優先カードの次に並ぶ）
    (!card.priority && card.thin_fast && !card.watch_until) ? "card--thinfast" : "",
    (!card.priority && card.watch_until) ? "card--watch" : "",
  ].filter(Boolean).join(" ");

  const thumb = buildThumbHtml(card.image_url, card.mercari_url);

  // 2026-11-14：フリマウォッチ監視タブ（buildFurimaCardEl）の表示方式に統一。
  // 現在のメルカリ価格から値切れた場合の見込み利益を実利益率・ROIの括弧内に
  // 併記する。card.pmaxは2026-09-11以降すでに純粋な損益分岐点（Amazon価格-FBA
  // 手数料、required_margin等の先引きなし）なので、そのまま損益分岐点として使える。
  // 2026-11-17：1割引き・2割引きの両方の見込みを並べて見られるよう拡張。
  const breakeven       = Number(card.pmax);
  const mercariPriceNum = Number(card.mercari_price);
  const amazonPriceNum  = Number(card.amazon_price);
  const setN            = setQty(card); // セット品は利益・率を1個あたりで出す（価格・交渉額は出品の合計額のまま）

  function negotiationAt(ratio) {
    const negotiatedPrice = Number.isFinite(mercariPriceNum) ? Math.floor(mercariPriceNum * ratio) : null;
    const profit = (Number.isFinite(breakeven) && negotiatedPrice !== null) ? Math.floor(breakeven - negotiatedPrice / setN) : null;
    const margin = (profit !== null && amazonPriceNum) ? Math.round((profit / amazonPriceNum * 100) * 10) / 10 : null;
    const roi    = (profit !== null && negotiatedPrice) ? Math.round((profit / (negotiatedPrice / setN) * 100) * 10) / 10 : null;
    return { negotiatedPrice, profit, margin, roi };
  }

  const nego10 = negotiationAt(0.9); // 1割引き
  const nego20 = negotiationAt(0.8); // 2割引き

  // 2026-11-17：server.py側の「交渉次第」ルート（NEGOTIATION_ALL_ROUTES、交渉前の
  // 生価格では利益条件を満たさないが10%交渉できれば成立する候補）は、card.real_profit/
  // real_margin/roiに最初から10%交渉後の想定利益が入っている。商品名の「[交渉次第]」
  // タグで交渉前提だと分かるので、利益額・実利益率・ROIは常に「損益分岐点-価格」の
  // 生の実態値を表示するよう、card側の値を使わずここで算出し直す。
  const actualProfit = (Number.isFinite(breakeven) && Number.isFinite(mercariPriceNum)) ? Math.floor(breakeven - mercariPriceNum / setN) : null;
  const actualMargin = (actualProfit !== null && amazonPriceNum) ? Math.round((actualProfit / amazonPriceNum * 100) * 10) / 10 : null;
  const actualRoi    = (actualProfit !== null && mercariPriceNum) ? Math.round((actualProfit / (mercariPriceNum / setN) * 100) * 10) / 10 : null;

  const marginTargetText = (nego10.margin === null && nego20.margin === null) ? "" :
    `<span class="value-target">（1割:${formatPercent(nego10.margin)} ／ 2割:${formatPercent(nego20.margin)}）</span>`;
  const roiTargetText = (nego10.roi === null && nego20.roi === null) ? "" :
    `<span class="value-target">（1割:${formatPercent(nego10.roi)} ／ 2割:${formatPercent(nego20.roi)}）</span>`;

  el.innerHTML = `
    ${isTreasure ? '<div class="treasure-badge">💎 お宝</div>' : ''}
    ${isHot ? '<div class="hot-badge">🔥 激熱</div>' : ''}
    <div class="swipe-flag flag-like">仕入れ対象</div>
    <div class="swipe-flag flag-nope">却下</div>
    <div class="swipe-flag flag-skip">あとで</div>
    <div class="swipe-flag flag-back">戻る</div>
    ${planPos >= 0 ? planBandHtml(card, planPos)
      : card.priority ? `<div class="priority-band">⭐ 優先精査<span class="priority-band-reason">${escapeHtml(card.priority_reason || "")}</span></div>`
      : card.watch_until ? `<div class="watch-band">⏸ 様子見中<span class="priority-band-reason">仕入れた商品の売れ行き待ち・${escapeHtml(formatWatchUntil(card.watch_until))}まで優先から外しています</span></div>`
      : card.thin_fast ? `<div class="thinfast-band">🔄 高回転・薄利<span class="priority-band-reason">約${escapeHtml(String(card.thin_fast_days))}日で売れる見込み</span></div>` : ""}
    ${thumb}
    <div class="card-body">
      ${formatPastJudgment(card)}
      <p class="card-name">${escapeHtml(card.name)}</p>
      <p class="card-sub">
        型番：${escapeHtml(card.model)}<button class="copy-btn" data-copy="${escapeAttr(card.model)}" aria-label="型番をコピー"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg></button>
        ／ ASIN：${escapeHtml(card.asin)}<button class="copy-btn" data-copy="${escapeAttr(card.asin)}" aria-label="ASINをコピー"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg></button>
        ／ 検知：${escapeHtml(formatHitTime(card.date))}
        ／ ランク：${formatRank(card.rank)}
      </p>
      <!-- 2026-12-08：リンクボタンは左手の親指が届く中段へ（ユーザー：最下段だと押しにくい） -->
      <div class="card-links card-links-mid">
        <a class="link-btn ${marketplaceInfo(card.mercari_url).cls}" href="${escapeAttr(card.mercari_url)}">${marketplaceInfo(card.mercari_url).label}</a>
        <a class="link-btn link-monotracer" href="https://www.mono-tracer.com/#/product/${encodeURIComponent(card.asin)}">モノトレ</a>
        <a class="link-btn link-amazon" href="https://www.amazon.co.jp/dp/${encodeURIComponent(card.asin)}">Amazon</a>
        <a class="link-btn link-keepa" href="https://keepa.com/#!product/5-${encodeURIComponent(card.asin)}">Keepa</a>
        <button class="link-btn link-check-restriction no-swipe" data-asin="${escapeAttr(card.asin)}">制限確認</button>
        <button class="link-btn link-report-model no-swipe" data-model="${escapeAttr(card.model)}" data-asin="${escapeAttr(card.asin)}" data-name="${escapeAttr(card.name)}" data-url="${escapeAttr(card.mercari_url)}">🚩通報</button>
        <button class="link-btn link-asin-fix no-swipe" data-row="${card.row}">ASIN修正</button>
      </div>
      ${setNoteHtml(card)}
      ${thinOkHtml(card)}
      ${buyVerdictHtml(card, actualProfit, amazonPriceNum)}
      ${histHtml(card)}
      ${formatQsLine(card)}
      <div class="card-highlight">
        <div class="highlight-box highlight-margin">
          <span class="label">実利益率</span>
          <span class="value">${formatPercent(actualMargin)}${marginTargetText}</span>
        </div>
        <div class="highlight-box highlight-roi">
          <span class="label">ROI</span>
          <span class="value">${formatPercent(actualRoi)}${roiTargetText}</span>${roiNeedHtml(card)}
        </div>
        ${formatKakeBox(card.amazon_price, unitPrice(card))}
      </div>
      <div class="card-grid">
        <div><span>Amazon価格</span><span class="price-val" data-price="${card.amazon_price}">${formatYen(card.amazon_price)}</span><button class="recheck-price-btn no-swipe" data-row="${card.row}" data-asin="${escapeAttr(card.asin)}" data-model="${escapeAttr(card.model)}" aria-label="価格を再調査">🔄</button>${priceDateHtml(card.price_date)}</div>
        <div><span>価格</span>${formatYen(card.mercari_price)}</div>
        <div><span>損益分岐点</span>${formatYen(card.pmax)}</div>
        <div><span>利益額${setN > 1 ? "（1個）" : ""}</span>${formatYen(actualProfit)}</div>
        <div class="card-grid-wide card-nego"><span>交渉</span>1割 ${formatYen(nego10.negotiatedPrice)}→利益${formatYen(nego10.profit)} ／ 2割 ${formatYen(nego20.negotiatedPrice)}→利益${formatYen(nego20.profit)}</div>
      </div>
      <details class="card-keepa">
        <summary class="keepa-summary no-swipe">📈 Keepa（90日）を開く</summary>
        <div class="keepa-graph-wrap">
          <img class="keepa-graph" data-src="${'https://graph.keepa.com/pricehistory.png?asin='+encodeURIComponent(card.asin)+'&domain=5&amazon=1&new=1&used=1&salesrank=1&range=90&width=800&cAmazon=f5a623&cNew=4fc3f7&cUsed=aaaaaa&cSales=8e44ad&cFont=1b2733&cBackground=ffffff'}" alt="Keepaグラフ">
          <button class="keepa-reload-btn" aria-label="グラフ再読込" title="グラフ再読込">🔄</button>
        </div>
      </details>
    </div>
  `;
  return el;
}

// 2026-12-06：買う／見送るの目安バッジ（ユーザー：脳死でも買える分かりやすい基準がほしい）。
// 2026-12-17：基準を「利益率」から「お金の働き」に変更。
//   ユーザー：資金はギリギリ。利益率が低いと心理的に避けてしまうので、回収の速さと薄利のバランスを基準にしてほしい。
//   お金の働き ＝ 1万円を30日使って手元に残る金額 ＝ 手残り ÷ 仕入れ値 × 10,000 × 30 ÷ 回収日数
//     手残り  ＝ 見込み利益 ×（回収日数ごとの実現率）
//     回収日数 ＝ 売れる目安 ＋ 納品にかかる日数（仕入れてから売れるまで最短で約10日）
//   この1年の平均（いつもの仕入れ）が約3,500円。根拠は売れた673個：30日以内に売れた分は使ったお金×時間の23%で利益の50%、
//   61日以上は53%で利益の23%。同じ利益率13%でも早く売れれば、売れ残る厚利より効率がよい。
//   ◎ いつもの約1.4倍以上（5,000円〜）・手残り500円以上  ○ いつもの仕入れ以上（3,500円〜）・手残り400円以上
//   💬 2割までの値引きで○に届く → いくら以下なら買いかを出す（実際の仕入れの多くは値下げ後の価格で買っている）
//   × 2割引きでも届かない／売れる目安46日超
// 2026-12-17：ひと目で分かるように S〜D のランクで出す（ユーザー希望）。
//   S＝いつもの2.5倍以上・手残り800円以上（12/15の277件で約6%）／A＝◎／B＝○／C＝💬値引きできれば買い／D＝×／？＝自分で確認（本体がカート・カートなし・目安なし）
// 売れる目安（QS販売数からの予測）と実際の日数の合い具合は、まだ件数不足で確かめられていない。
const VERDICT_OK_DAYS = 45;
const RECOVERY_LEAD_DAYS = 10;   // 仕入れ→FBA納品まで
// 2026-12-26：返金・納品送料など（実績は1個約126円・月で変わる）は仕入れの判断を弱めるので引かない（本人判断）。最終的な利益（ログタブ・答え合わせ）では実額を引く
const RECOVERY_COST = 0;
const RECOVERY_AVG = 3500;       // いつもの仕入れ（1年の平均）
const RECOVERY_GREAT = 5000;
const RECOVERY_NET_OK = 400, RECOVERY_NET_GREAT = 500;
const RECOVERY_S_TIMES = 2.5, RECOVERY_NET_S = 800;
const RECOVERY_NEGO_MAX = 0.2;   // 値引き交渉で見込む上限
const RECOVERY_THIN_MARGIN = 25; // 利益率がこれ未満の買い判定は「薄利でも」と書く
function recoveryKeepRate(totalDays) { return totalDays <= 30 ? 0.8 : totalDays <= 60 ? 0.67 : 0.6; }
// 利益が0になる仕入れ値（カート価格の方が安ければそちら・納品代行込み）
function recoveryTop(card) {
  const pmax = Number(card.pmax), price = unitPrice(card);
  if (!(pmax > 0) || !(price > 0)) return null;
  const cp = cartProfit(card);
  const top = cp != null ? Math.min(pmax, cp + price) : pmax;
  return top - (card.qs && card.qs.large ? PLAN_OUTSOURCE_FEE_LARGE : PLAN_OUTSOURCE_FEE);
}
function recoveryCalc(card, days) {
  const top = recoveryTop(card), price = unitPrice(card);
  if (top == null || days == null || !Number.isFinite(Number(days))) return null;
  const total = RECOVERY_LEAD_DAYS + Number(days);
  const keep = recoveryKeepRate(total);
  const net = (top - price) * keep - RECOVERY_COST;
  const power = net / price * 10000 * 30 / total;
  // ○に届く仕入れ値（お金の働きと手残りの両方を満たす上限）
  const byPower = (top * keep - RECOVERY_COST) / (keep + RECOVERY_AVG * total / 300000);
  const byNet = top - (RECOVERY_COST + RECOVERY_NET_OK) / keep;
  const target = Math.floor(Math.min(byPower, byNet) / 10) * 10;
  const level = power >= RECOVERY_GREAT && net >= RECOVERY_NET_GREAT ? "great"
    : target >= price || (power >= RECOVERY_AVG && net >= RECOVERY_NET_OK) ? "ok"
    : target >= price * (1 - RECOVERY_NEGO_MAX) ? "nego" : "ng";
  const times = power / RECOVERY_AVG;
  const rank = level === "great" ? (times >= RECOVERY_S_TIMES && net >= RECOVERY_NET_S ? "S" : "A") : level === "ok" ? "B" : level === "nego" ? "C" : "D";
  // target は出品の合計額（セット品は1個あたり×個数）で返す
  return { net, power, total, target: target * setQty(card), level, times, rank };
}
function recoveryTimesText(r) {
  return r.net <= 0 ? "手残りなし" : `いつもの${r.times.toFixed(1)}倍`;
}
function buyVerdict(card, profit, amazonPrice) {
  const cp = cartProfit(card);
  const p = (cp != null && cp < profit) ? cp : profit;
  if (p == null || !Number.isFinite(p)) return null;
  const margin = amazonPrice ? p / amazonPrice * 100 : null;
  const q = card.qs;
  const days = rankDays(q);
  const varNote = rankDaysNote(q);
  const cartTxt = cp != null && cp < profit ? `（カート価格・${formatYen(profit - cp)}減）` : "";
  const pTxt = `利益${formatYen(p)}${cartTxt}`;
  const mTxt = margin != null ? `・率${Math.round(margin)}%` : "";
  if (p <= 0) return { cls: "v-ng", label: "× 見送り", why: pTxt };
  // 2026-12-06：Amazon本体がカートを取っている／カートが無い商品はプランと同じく買い判定にしない
  if (q && q.buybox === "なし") {
    // 2026-12-14：新品が売れていれば「品切れぎみ」。利益はAmazon価格（自己発送の高値）次第なのでモノトレで売値を確かめる
    if (Number(q.avg) >= CART_NONE_SELLING_MIN) return { cls: "v-scarce", mark: "🔍", label: "品切れぎみ・要チェック", why: `新品は月${q.avg}個売れている・売れる値段をモノトレで確認・${pTxt}${mTxt}` };
    // 2026-12-18：品切れぎみと見分けにくいという指摘で、こちらは灰色・品切れぎみは紫に分けた
    return { cls: "v-nocart", mark: "🚫", label: "カートなし", why: `出しても売れにくい・${pTxt}${mTxt}` };
  }
  if (planAmazonBlocks(q)) return { cls: "v-maybe", label: "△ 本体がカート", why: `本体にカートを取られやすい・${pTxt}${mTxt}` };
  const r = recoveryCalc(card, days);
  if (!r) return { cls: "v-maybe", label: q ? "△ 売れる目安なし" : "△ 販売数を調べ中", why: `${pTxt}${mTxt}・${q ? "販売数を見て判断" : "調べ終わるとランクが出ます"}` };
  if (days > VERDICT_OK_DAYS) return { cls: "v-ng", label: "× 見送り", why: varNote ? `この種類が遅い：${varNote}・${pTxt}` : `売れるのが遅い（目安${days}日）・お金が止まる・${pTxt}` };
  const back = `約${r.total}日で回収${varNote ? `・${varNote}` : ""}`;
  const facts = `${recoveryTimesText(r)}・手残り約${formatYen(Math.round(r.net / 10) * 10)}・${back}${cartTxt ? "・カート価格で計算" : ""}`;
  const thin = margin != null && margin < RECOVERY_THIN_MARGIN;
  // 2026-12-30：レビューがこの種類に1件も無い時は「買い」と言い切らない（ランクの文字はそのまま）
  const ve = varEstimate(q);
  if (ve && ve.noReview && (r.level === "great" || r.level === "ok")) {
    return { rank: r.rank, cls: "v-ok", label: "売れる種類か確認してから", why: `この種類のレビューが0件・${facts}` };
  }
  if (r.level === "great") return { rank: r.rank, cls: r.rank === "S" ? "v-s" : "v-buy", label: `${thin ? "薄利でも" : ""}${r.rank === "S" ? "最優先で買い" : "即買い"}`, why: facts };
  if (r.level === "ok") return { rank: "B", cls: "v-ok", label: thin ? "薄利でも買い" : "買い", why: facts };
  if (r.level === "nego") {
    const cut = Number(card.mercari_price) - r.target;
    return { rank: "C", cls: "v-nego", label: `${formatYen(r.target)}以下なら買い`, why: `あと${formatYen(cut)}（${Math.ceil(cut / Number(card.mercari_price) * 100)}%）値引き・今のままだと${r.net <= 0 ? "手残りなし" : `いつもの${r.times.toFixed(1)}倍`}・${back}` };
  }
  return { cls: "v-ng", label: "× 見送り", why: r.net <= 0 ? `手残りなし・2割引きでも届かない・${pTxt}` : `${facts}・2割引きでも届かない` };
}
// 2026-12-26：ROIの合格ライン（ユーザー：今の自分の状況でROIはどれくらいを基準にすればいいか）。
// ROIは売れるまでの日数で必要な高さが変わる（月30万÷回転資金100万＝月30%のお金の増え方が要る）。
// この商品の売れる目安で、Bランク（いつもの仕入れ＝お金の働き3,500円）に届くROIを、カードのROIと同じ
// 「（損益分岐点−仕入れ値）÷仕入れ値」で出す。仕入れ値が recoveryCalc の target 以下になるROIなので、
// 合格＝Bランク以上と同じ意味。本体がカート・カートなし・目安なしは出さない（ランクも？のため）
function roiNeedHtml(card) {
  const q = card.qs;
  const days = rankDays(q);
  if (days === null) return "";
  if (q.buybox === "なし" || planAmazonBlocks(q)) return "";
  const pmax = Number(card.pmax), unit = unitPrice(card);
  if (!(pmax > 0) || !(unit > 0)) return "";
  if (days > VERDICT_OK_DAYS) return `<span class="roi-need roi-need-ng">合格なし（目安${days}日）</span>`;
  const r = recoveryCalc(card, days);
  if (!r) return "";
  const tUnit = r.target / setQty(card);
  if (!(tUnit > 0) || tUnit >= pmax) return `<span class="roi-need roi-need-ng">合格なし</span>`;
  const need = Math.ceil((pmax - tUnit) / tUnit * 100);
  const ok = r.level === "great" || r.level === "ok";
  return `<span class="roi-need ${ok ? "roi-need-ok" : "roi-need-ng"}">合格 ${need}%以上</span>`;
}
// 2026-12-26：「薄利・速い：でも買ってOK」の帯。本人：「薄利でも30日以内に売れれば月58%、が自分の意識に無く、
// 無意識に薄利を避けてしまう。この情報を植え付けないとまた避ける」「〇〇%増えると書いてあると意識する」。
// ROI 60%未満・売れる目安30日以内・ランクS〜B（合格）のカードだけに出す。数字は
//   この商品：1か月で約○%増える（recoveryCalc の power ＝ 1万円を30日使って残る額 → %）
//   実績：答え合わせ_1年 の「〜60%・30日以内」の枠（毎晩更新。ダッシュボードから読み、この端末に保存）
const THIN_OK_ROI = 60, THIN_OK_DAYS = 30;
const RR_YEAR_KEY = "amacari_rr_year";
let RR_THIN_FAST = null;
try { RR_THIN_FAST = JSON.parse(localStorage.getItem(RR_YEAR_KEY) || "null"); } catch (e) {}
function applyRankReview(rr) {
  const rows = rr && rr.year && rr.year.rows;
  if (!rows || !rows.length) return;
  const cell = (rb, db) => rows.find(r => r["想定ROI"] === rb && r["売れるまで"] === db);
  const tf = cell("〜60%", "30日以内"), rs = cell("100%〜", "61日〜");
  if (!tf || !(Number(tf["個数"]) > 0)) return;
  RR_THIN_FAST = {
    pct: Math.round(Number(tf["お金の増え方（1か月あたり）"]) * 100), n: Number(tf["個数"]),
    slowPct: rs && Number(rs["個数"]) > 0 ? Math.round(Number(rs["お金の増え方（1か月あたり）"]) * 100) : null,
    at: Date.now(),
  };
  try { localStorage.setItem(RR_YEAR_KEY, JSON.stringify(RR_THIN_FAST)); } catch (e) {}
}
async function refreshRankReviewStats() {
  if (RR_THIN_FAST && Date.now() - (RR_THIN_FAST.at || 0) < 12 * 3600 * 1000) return;
  try {
    const d = await gasFetch("dashboard");
    if (d && !d.error) applyRankReview(d.rankReview);
  } catch (e) {}
}
// 2026-12-26：前に売った時の実績（Code.gs attachSoldHistory_ → card.hist。sell_actual.py「実利益_ASIN別」）。
// 本人：売れた実績が想定の57%しかない。値崩れしやすい商品を2回目から見分ける。
// 実現率は1個ずつの「実際の利益÷想定の利益」（返金・送料は含まない。全体の平均は約0.7）
const HIST_GOOD_RATIO = 0.85, HIST_BAD_RATIO = 0.6, HIST_SLOW_DAYS = 45;
function histBad(h) {
  return !!h && h.n > 0 && ((h.ratio != null && h.ratio < HIST_BAD_RATIO) || (h.days != null && h.days > HIST_SLOW_DAYS) || h.loss * 2 >= h.n);
}
function histHtml(card) {
  const h = card.hist;
  if (!h || !(h.n > 0)) return "";
  const bad = histBad(h);
  const good = !bad && h.ratio != null && h.ratio >= HIST_GOOD_RATIO && (h.days == null || h.days <= 30);
  // 値崩れ（実現率が低い・赤字）と、値段は保てたが遅い、を言い分ける（MM1000：想定の100%・中央57日を「崩れた」と出さない）
  const fell = bad && ((h.ratio != null && h.ratio < HIST_BAD_RATIO) || h.loss * 2 >= h.n);
  const head = fell ? "⚠ 前に売った時は崩れた" : bad ? "⚠ 前に売った時は遅かった" : good ? "✓ 前に売った時は想定どおり" : "📊 前に売った実績";
  const parts = [`${h.n}個`];
  if (h.ratio != null) parts.push(h.ratio < 0 ? "合計で赤字" : `想定の${Math.round(h.ratio * 100)}%`);
  if (h.days != null) parts.push(`売れるまで中央${h.days}日`);
  if (h.price_ratio != null && h.price_ratio < 0.95) parts.push(`出品価格の${Math.round(h.price_ratio * 100)}%で売れた`);
  if (h.loss) parts.push(`赤字${h.loss}個`);
  if (h.refund) parts.push(`返金${h.refund}件`);
  return `<div class="hist-line ${bad ? "hist-bad" : good ? "hist-good" : "hist-mid"}"><b>${head}</b>：${parts.join("・")}</div>`;
}

// 2026-12-26：同じ商品を2個以上仕入れる時の注意（購入画面の数量）。
// 根拠（売れた745個）：まとめ買いは想定の65%・売れるまで中央44日、1個だけは73%・27日
const QTY_WARN_DAYS = 30;
function updateQtyWarn() {
  const el = document.getElementById("purchase-qty-warn");
  if (!el) return;
  const card = state.pendingPurchase;
  const n = Math.max(1, Number(document.getElementById("purchase-qty").value) || 1);
  const q = card && card.qs;
  const d = q && q.status === "ok" ? rankDays(q) : null;
  const bad = card && histBad(card.hist);
  if (!card || n < 2 || (d != null && d * n <= QTY_WARN_DAYS && !bad)) { el.classList.add("hidden"); el.innerHTML = ""; return; }
  const lines = [];
  if (d == null) lines.push(`売れる目安が分からないので、${n}個売り切れるか読めません`);
  else if (d * n > QTY_WARN_DAYS) lines.push(`${n}個売り切るまで約${d * n}日（1個あたり約${d}日）`);
  if (bad) lines.push(`この商品は前に売った時、${(card.hist.ratio || 0) < 0 ? "合計で赤字" : `想定の${Math.round((card.hist.ratio || 0) * 100)}%`}・中央${card.hist.days ?? "?"}日`);
  if (n > setQty(card)) lines.push("過去のまとめ買いは想定の65%・売れるまで中央44日（1個だけは73%・27日）。1個にしておくのが無難です");
  el.innerHTML = `<b>⚠ ${n}個で大丈夫？</b><br>` + lines.join("<br>");
  el.classList.remove("hidden");
}
document.getElementById("purchase-qty").addEventListener("input", updateQtyWarn);

function thinOkHtml(card) {
  const q = card.qs;
  const days = rankDays(q);
  if (days === null || days > THIN_OK_DAYS) return "";
  if (q.buybox === "なし" || planAmazonBlocks(q)) return "";
  const pmax = Number(card.pmax), unit = unitPrice(card);
  if (!(pmax > 0) || !(unit > 0)) return "";
  if ((pmax - unit) / unit * 100 >= THIN_OK_ROI) return "";
  const r = recoveryCalc(card, days);
  if (!r || !(r.level === "great" || r.level === "ok")) return "";
  const s = RR_THIN_FAST;
  const ev = s && s.n ? `過去の同じ枠（薄利・30日以内）${s.n}個の実績は月${s.pct}%${s.slowPct != null && s.slowPct < s.pct ? `。ROIが高くて遅い商品（月${s.slowPct}%）より増えた` : ""}` : "";
  return `<div class="thinok-band"><b>🔄 薄利・速い：でも買ってOK</b><span>このお金は1か月で約${Math.round(r.power / 100)}%増える${ev ? `<br>${ev}` : ""}</span></div>`;
}
function buyVerdictHtml(card, profit, amazonPrice) {
  const v = buyVerdict(card, profit, amazonPrice);
  if (!v) return "";
  const rank = v.rank || v.mark || (v.cls === "v-ng" ? "D" : "？");
  const label = v.label.replace(/^[×△] /, "");
  return `<div class="buy-verdict ${v.cls}"><i class="bv-rank">${rank}</i><div class="bv-text"><b>${label}</b><span>${escapeHtml(v.why)}</span></div></div>`;
}

// 2026-11-29：仕入れ掛け率（仕入れ値 ÷ Amazon価格）。ユーザーの「利益不足」の却下は
// 利益の金額より掛け率で決まっていた（判定データ：仕入れの約3/4が6割以下・7割以上は却下の方が多い）。
// 自動では何も外さず、判断材料としてカードに出すだけ。7割以上は琥珀色・6割未満は緑。
function formatKakeBox(amazonPrice, buyPrice) {
  const a = Number(amazonPrice), b = Number(buyPrice);
  if (!(a > 0) || !(b > 0)) return "";
  const r = b / a;
  const cls = r >= 0.7 ? "kake-high" : r < 0.6 ? "kake-low" : "";
  return `<div class="highlight-box highlight-kake ${cls}">
          <span class="label">掛け率</span>
          <span class="value">${(r * 10).toFixed(1)}割</span>
        </div>`;
}

// ---------- フリマウォッチ監視タブ：カードのレンダリング ----------

function renderFurimaStack() {
  refreshAllIfVisible();
  els.furimaStack.querySelectorAll(".card").forEach(c => c.remove());

  const done = Math.max(state.furimaTotalCount - state.furimaCards.length, 0);
  els.furimaProgressLabel.textContent = `${done} / ${state.furimaTotalCount}`;
  updateLateBtn("furima");

  if (state.furimaCards.length === 0) {
    els.furimaEmpty.textContent = emptyNote("furima", "判定待ちの商品はありません。お疲れさまでした。");
    els.furimaEmpty.style.display = "block";
    return;
  }
  els.furimaEmpty.style.display = "none";

  const visible = state.furimaCards.slice(0, 3).reverse();
  visible.forEach((card, i) => {
    const el = buildFurimaCardEl(card);
    hydrateItemPhotos(el);
    const depthFromTop = visible.length - 1 - i;
    el.style.zIndex = String(100 - depthFromTop);
    el.style.transform = `scale(${1 - depthFromTop * 0.04}) translateY(${depthFromTop * 10}px)`;
    if (depthFromTop === 0) attachSwipe(el, card, "furima");
    els.furimaStack.appendChild(el);
  });
}

function buildFurimaCardEl(card) {
  const el = document.createElement("div");
  el.className = "card";

  const thumb = buildThumbHtml(card.image_url, card.url);

  const links = [
    `<a class="link-btn link-mercari" href="${escapeAttr(card.url)}">商品ページ</a>`,
  ];
  if (card.asin) {
    links.push(`<a class="link-btn link-monotracer" href="https://www.mono-tracer.com/#/product/${encodeURIComponent(card.asin)}">モノトレ</a>`);
    links.push(`<a class="link-btn link-amazon" href="https://www.amazon.co.jp/dp/${encodeURIComponent(card.asin)}">Amazon</a>`);
    links.push(`<a class="link-btn link-keepa" href="https://keepa.com/#!product/5-${encodeURIComponent(card.asin)}">Keepa</a>`);
    links.push(`<button class="link-btn link-check-restriction no-swipe" data-asin="${escapeAttr(card.asin)}">制限確認</button>`);
  }
  if (card.model) {
    links.push(`<button class="link-btn link-exclude-model no-swipe" data-model="${escapeAttr(card.model)}">🚫型番除外</button>`);
  }

  const modelLine = card.model
    ? `型番：${escapeHtml(card.model)}<button class="copy-btn" data-copy="${escapeAttr(card.model)}" aria-label="型番をコピー"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg></button> ／ `
    : "";
  const asinLine = card.asin
    ? ` ／ ASIN：${escapeHtml(card.asin)}<button class="copy-btn" data-copy="${escapeAttr(card.asin)}" aria-label="ASINをコピー"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg></button>`
    : "";

  // 2026-11-17：AR/RT（buildCardEl）と同じ1割・2割の2段階表示に統一。
  // card.negotiated_price/max_profit/max_margin/max_roiはサーバー側で2割固定の
  // 値しか持っていないため、ここでも同じ考え方（card.breakeven・card.priceから
  // そのつど算出）に揃えて1割分も自前で計算する。
  const fPriceNum     = Number(card.price);
  const fBreakeven    = Number(card.breakeven);
  const fAmazonPrice  = Number(card.amazon_price);

  function fNegotiationAt(ratio) {
    const negotiatedPrice = Number.isFinite(fPriceNum) ? Math.floor(fPriceNum * ratio) : null;
    const profit = (Number.isFinite(fBreakeven) && negotiatedPrice !== null) ? fBreakeven - negotiatedPrice : null;
    const margin = (profit !== null && fAmazonPrice) ? Math.round((profit / fAmazonPrice * 100) * 10) / 10 : null;
    const roi    = (profit !== null && negotiatedPrice) ? Math.round((profit / negotiatedPrice * 100) * 10) / 10 : null;
    return { negotiatedPrice, profit, margin, roi };
  }

  // 2026-12-17：AR/RTと同じランク（S〜D）と販売数。フリマのカードは損益分岐点・価格の項目名が違うので合わせる
  const fRankCard = { ...card, pmax: fBreakeven, mercari_price: fPriceNum, _noSet: true };
  const rankHtml = card.asin && fBreakeven > 0 && fPriceNum > 0
    ? thinOkHtml(fRankCard) + buyVerdictHtml(fRankCard, fBreakeven - fPriceNum, fAmazonPrice) + histHtml(fRankCard) + formatQsLine(fRankCard) : "";

  const fNego10 = fNegotiationAt(0.9); // 1割引き
  const fNego20 = fNegotiationAt(0.8); // 2割引き

  const fMarginTargetText = (fNego10.margin === null && fNego20.margin === null) ? "" :
    `<span class="value-target">（1割:${formatPercent(fNego10.margin)} ／ 2割:${formatPercent(fNego20.margin)}）</span>`;
  const fRoiTargetText = (fNego10.roi === null && fNego20.roi === null) ? "" :
    `<span class="value-target">（1割:${formatPercent(fNego10.roi)} ／ 2割:${formatPercent(fNego20.roi)}）</span>`;

  el.innerHTML = `
    <div class="swipe-flag flag-like">仕入れ対象</div>
    <div class="swipe-flag flag-nope">却下</div>
    <div class="swipe-flag flag-skip">あとで</div>
    <div class="swipe-flag flag-back">戻る</div>
    ${thumb}
    <div class="card-body">
      <p class="card-name">${escapeHtml(card.name)}</p>
      <p class="card-sub">${modelLine}サービス：${escapeHtml(card.service)}${asinLine} ／ 検知：${escapeHtml(formatHitTime(card.date))}</p>
      <div class="card-links card-links-mid">
        ${links.join("\n")}
      </div>
      ${rankHtml}
      <div class="card-highlight">
        <div class="highlight-box highlight-margin">
          <span class="label">実利益率</span>
          <span class="value">${formatPercent(card.margin)}${fMarginTargetText}</span>
        </div>
        <div class="highlight-box highlight-roi">
          <span class="label">ROI</span>
          <span class="value">${formatPercent(card.roi)}${fRoiTargetText}</span>${card.asin && fBreakeven > 0 && fPriceNum > 0 ? roiNeedHtml(fRankCard) : ""}
        </div>
        ${formatKakeBox(card.amazon_price, card.price)}
      </div>
      <div class="card-grid">
        <div><span>Amazon価格</span><span class="price-val" data-price="${card.amazon_price}">${formatYen(card.amazon_price)}</span><button class="recheck-price-btn no-swipe" data-row="${card.row}" data-asin="${escapeAttr(card.asin)}" data-model="${escapeAttr(card.model)}" aria-label="価格を再調査">🔄</button>${priceDateHtml(card.price_date)}</div>
        <div><span>交渉金額（1割）</span>${formatYen(fNego10.negotiatedPrice)}</div>
        <div><span>損益分岐点</span>${formatYen(card.breakeven)}</div>
        <div><span>交渉利益（1割）</span>${formatYen(fNego10.profit)}</div>
        <div><span>価格</span>${formatYen(card.price)}</div>
        <div><span>交渉金額（2割）</span>${formatYen(fNego20.negotiatedPrice)}</div>
        <div><span>利益額</span>${formatYen(card.real_profit)}</div>
        <div><span>交渉利益（2割）</span>${formatYen(fNego20.profit)}</div>
      </div>
    </div>
  `;
  return el;
}

// ---------- Amazon価格インライン編集 ----------

function recalcWithNewPrice(card, newPrice) {
  // 2026-09-11：pmaxを純粋な損益分岐点（Amazon価格-手数料）に変更したため、
  // Amazon価格が変わった分はそのまま1:1でpmaxに反映される（旧×0.85は不要）。
  // diffがそのまま実利益額になるため、real_profit/real_marginの補正も不要。
  const pmax = Math.round(Number(card.pmax) + (newPrice - Number(card.amazon_price)));
  const mercariPrice = unitPrice(card); // セット品は1個あたり
  const diff = Math.round(pmax - mercariPrice);
  const roi = mercariPrice ? Math.round(diff / mercariPrice * 1000) / 10 : 0;
  const margin = newPrice ? Math.round(diff / newPrice * 1000) / 10 : 0;
  const score = Math.round((roi * 0.5 + margin * 0.3 + newPrice / 1000 * 0.2) * 10) / 10;
  const real_profit = diff;
  const real_margin = margin;
  return { amazon_price: newPrice, pmax, diff, roi, margin, score, real_profit, real_margin };
}

// FRタブ用：breakeven（真の損益分岐点）はシートに直接保存されていないため、
// AR側のrecalcWithNewPriceと同じ考え方（価格差分をそのまま加算）で再構成する。
function recalcFurimaWithNewPrice(card, newPrice) {
  const breakeven = Math.round(Number(card.breakeven) + (newPrice - Number(card.amazon_price)));
  const price = Number(card.price);
  const realProfit = breakeven - price;
  const margin = newPrice ? Math.round(realProfit / newPrice * 1000) / 10 : 0;
  const roi = price ? Math.round(realProfit / price * 1000) / 10 : 0;
  // 2026-11-17：1割/2割の交渉金額・交渉利益はbuildFurimaCardElがbreakeven・price・
  // amazon_priceからそのつど算出するため、ここで持つ必要はなくなった。
  return { amazon_price: newPrice, breakeven, real_profit: realProfit, margin, roi };
}

// 2026-12-24：カードのAmazon価格をいつ調べたか（hits T列＝list.jsonのupdated、入念調査・🔄で今日に）。
// 値段が取れずランクだけ取れた時に日付が進んで古い値段が新しく見えていたのを直したので、ここに出す。
// PRICE_DATE_OLD_DAYS 日以上前は赤。古い行（T列が空）は何も出さない。
const PRICE_DATE_OLD_DAYS = 7;
function tokyoYmd(d) {
  return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
function priceDateHtml(ymd) {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return "";
  const today = tokyoYmd(new Date());
  const days = Math.round((Date.parse(today) - Date.parse(ymd)) / 86400000);
  const md = Number(ymd.slice(5, 7)) + "/" + Number(ymd.slice(8, 10));
  const label = days <= 0 ? "今日時点" : md + "時点";
  return `<span class="price-date${days >= PRICE_DATE_OLD_DAYS ? " old" : ""}" title="このAmazon価格を調べた日">${label}</span>`;
}
// 2026-09-11：手入力での価格編集は「利益少ない」に見える商品をわざわざ調べ直す
// 手間が大きく結局そのまま却下されがちだったため廃止し、その場でSP-APIから
// 最新のAmazon価格を取得するボタンに置き換えた（GAS側でprice_recheck_queue
// シートにも積まれ、後でasin-tools/server.pyがlist.jsonへ反映する）。
// 2026-12-01：RT・発掘・RSのカードにも🔄が出ていたのに、押したときの処理がARにしか
// つながっておらず、押しても何も起きなかった。同じ処理を4つのタブに付ける。
// RT・RSのカードはhitsシート、発掘はdesc_hitsシートの行（kindでGAS側の書き込み先を分ける）。
// 2026-12-24：全部タブからも使うため、処理を関数に分けた（中身は従来どおり）。
// findCard(row) でカードを探す（全部タブは後回しに隠れているカードも探す）。
async function recheckHitsPrice(btn, findCard, rerender, kind) {
  if (btn.disabled) return;
  const row = Number(btn.dataset.row);
  const asin = btn.dataset.asin;
  const model = btn.dataset.model;
  const originalLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = "…";
  try {
    const res = await gasPost("recheckPrice", { asin, model });
    const data = await res.json();
    if (data.error || !data.price) {
      alert(data.error || "価格を取得できませんでした");
      return;
    }
    const card = findCard(row);
    if (!card) return;
    const before = Number(card.amazon_price);
    const upd = recalcWithNewPrice(card, data.price);
    Object.assign(card, upd);
    if (kind === "hits") card.price_date = tokyoYmd(new Date());  // GAS側でT列も今日になる
    await gasPost("updateAmazonPrice", { row, kind, ...upd });
    rerender();
    // 価格が同じだと画面が何も変わらず、押せていないように見えるので結果を出す
    showToast(before === data.price
      ? `Amazon価格は変わらず ${formatYen(data.price)} でした`
      : `Amazon価格を ${formatYen(before)} → ${formatYen(data.price)} に更新しました`);
  } catch (err) {
    alert("価格再調査に失敗しました: " + err);
  } finally {
    btn.disabled = false;
    btn.textContent = originalLabel;
  }
}

[
  [els.stack, () => poolCards("amacari"), () => renderStack(), "hits"],
  [els.rtStack, () => poolCards("rt"), () => renderRtStack(), "hits"],
  [els.rsStack, () => state.rsCards, () => renderRsStack(), "hits"],
  [els.descStack, () => state.descCards, () => renderDescStack(), "desc"],
].forEach(([stackEl, getCards, rerender, kind]) => {
  stackEl.addEventListener("click", e => {
    const btn = e.target.closest(".recheck-price-btn");
    if (!btn) return;
    e.stopPropagation();
    recheckHitsPrice(btn, row => getCards().find(c => Number(c.row) === row), rerender, kind);
  });
});

// FRタブ用：recheckPrice自体はAR/FR共通（ASIN指定でSP-APIから最新価格を取得する
// だけの汎用action）だが、更新先の列構成が違うためupdateFurimaAmazonPriceで分ける。
async function recheckFurimaPrice(btn, findCard, rerender) {
  if (btn.disabled) return;
  const row = Number(btn.dataset.row);
  const asin = btn.dataset.asin;
  const model = btn.dataset.model;
  const originalLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = "…";
  try {
    const res = await gasPost("recheckPrice", { asin, model });
    const data = await res.json();
    if (data.error || !data.price) {
      alert(data.error || "価格を取得できませんでした");
      return;
    }
    const card = findCard(row);
    if (!card) return;
    const upd = recalcFurimaWithNewPrice(card, data.price);
    Object.assign(card, upd);
    await gasPost("updateFurimaAmazonPrice", { row, amazon_price: upd.amazon_price, margin: upd.margin });
    rerender();
  } catch (err) {
    alert("価格再調査に失敗しました: " + err);
  } finally {
    btn.disabled = false;
    btn.textContent = originalLabel;
  }
}

els.furimaStack.addEventListener("click", e => {
  const btn = e.target.closest(".recheck-price-btn");
  if (!btn) return;
  e.stopPropagation();
  recheckFurimaPrice(btn, row => poolCards("furima").find(c => c.row === row), () => renderFurimaStack());
});

// 2026-12-06：Keepaグラフは普段見ないのでたたんでおき（1画面に収めるため）、開いた時だけ読み込む
document.addEventListener("click", e => {
  const sum = e.target.closest(".keepa-summary");
  if (!sum) return;
  e.stopPropagation();
  const img = sum.parentElement.querySelector(".keepa-graph");
  if (img && !img.getAttribute("src") && img.dataset.src) img.src = img.dataset.src;
}, true);

// ---------- Keepaグラフ再読込 ----------

function handleKeepaReload(e) {
  const btn = e.target.closest(".keepa-reload-btn");
  if (!btn) return;
  e.stopPropagation();
  const img = btn.previousElementSibling;
  btn.disabled = true;
  btn.textContent = "…";
  img.style.opacity = "0.3";
  const restore = () => {
    img.style.opacity = "1";
    btn.textContent = "🔄";
    btn.disabled = false;
  };
  img.onload = restore;
  img.onerror = restore;
  img.src = img.src.split("&t=")[0] + "&t=" + Date.now();
}
els.stack.addEventListener("click", handleKeepaReload);


// ---------- コピー操作 ----------

// navigator.clipboardが使えない/失敗する環境向けのフォールバック
// （iOSのホーム画面PWA=standaloneモードでnavigator.clipboardが使えないケースがあるため2026-08-17追加）
function legacyCopy(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.top = "0";
  ta.style.left = "0";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
  document.body.removeChild(ta);
  return ok;
}

async function handleCopyClick(e) {
  const btn = e.target.closest(".copy-btn");
  if (!btn) return;
  e.stopPropagation();
  const text = btn.dataset.copy || "";
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch (e) {
    ok = false;
  }
  if (!ok) ok = legacyCopy(text);

  if (ok) {
    // btn.textContentだとSVGアイコンの中身が拾えず空文字になり、元アイコンが消えて
    // 二度と表示されなくなるバグがあったため、innerHTMLで元のマークアップごと保存する
    const original = btn.innerHTML;
    btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#2e7d32" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>';
    btn.disabled = true;
    setTimeout(() => { btn.innerHTML = original; btn.disabled = false; }, 1200);
  } else {
    alert("コピーに失敗しました。");
  }
}

els.stack.addEventListener("click", handleCopyClick);
// 2026-10-27追加：desc/rtタブにも同じcopy-btnが元々あったが
// リスナーがels.stackにしか付いておらず動いていなかった既存バグも合わせて修正。
els.descStack.addEventListener("click", handleCopyClick);
els.rtStack.addEventListener("click", handleCopyClick);
els.rsStack.addEventListener("click", handleCopyClick);
els.furimaStack.addEventListener("click", handleCopyClick);

// ---------- スワイプ操作 ----------

function attachSwipe(el, card, source) {
  source = source || "amacari";
  let startX = 0, startY = 0, dx = 0, dy = 0, dragging = false;
  let axis = null; // "x" or "y" - 最初の動きで方向を決め、以後はその軸だけにスライドを制限する
  let tapTile = null; // インデックスプリントの写真上で押し始めたら記録（動かさず離したら拡大表示）

  const likeFlag = el.querySelector(".flag-like");
  const nopeFlag = el.querySelector(".flag-nope");
  const skipFlag = el.querySelector(".flag-skip");
  const backFlag = el.querySelector(".flag-back");
  const flags = [likeFlag, nopeFlag, skipFlag, backFlag];

  const AXIS_LOCK_THRESHOLD = 8;
  const TAP_SLOP = 16;   // 写真タップとみなす指のぶれの上限(px)
  let tapStartAt = 0;

  function onStart(x, y) {
    dragging = true;
    startX = x; startY = y;
    dx = 0; dy = 0;
    axis = null;
    el.classList.add("dragging");
  }

  function onMove(x, y) {
    if (!dragging) return;
    dx = x - startX;
    dy = y - startY;

    if (!axis && (Math.abs(dx) > AXIS_LOCK_THRESHOLD || Math.abs(dy) > AXIS_LOCK_THRESHOLD)) {
      axis = Math.abs(dx) >= Math.abs(dy) ? "x" : "y";
    }

    const moveX = axis === "y" ? 0 : dx;
    const moveY = axis === "x" ? 0 : dy;
    el.style.transform = `translate(${moveX}px, ${moveY}px)`;

    flags.forEach(f => f.style.opacity = 0);
    if (axis === "x") {
      const ratio = Math.min(Math.abs(dx) / 120, 1);
      (dx > 0 ? likeFlag : nopeFlag).style.opacity = ratio;
    } else if (axis === "y") {
      const ratio = Math.min(Math.abs(dy) / 120, 1);
      (dy < 0 ? skipFlag : backFlag).style.opacity = ratio;
    }
  }

  function onEnd() {
    if (!dragging) return;
    dragging = false;
    el.classList.remove("dragging");
    const threshold = 100;
    const absX = Math.abs(dx), absY = Math.abs(dy);
    if (absX >= absY && absX > threshold) {
      // 2026-09-02修正：右スワイプも仕入れ状況モーダルが出るようになったため、
      // 左右どちらも選択が終わるまで次のスワイプをブロックする
      state.swipeBlocked = true;
      finishSwipe(el, card, dx > 0 ? "right" : "left", source);
    } else if (absY > absX && absY > threshold) {
      const dir = dy < 0 ? "up" : "down";
      // 2026-12-24：全部タブは並びを独自に持つ（元の山の順番は変えない）
      if (el.dataset.all === "1") {
        tapTile = null;
        finishAllVerticalSwipe(el, card, dir, source);
        return;
      }
      if (dir === "down") {
        const skipKey = source === "furima" ? "furimaSkipStack" : source === "desc" ? "descSkipStack" : source === "rt" ? "rtSkipStack" : source === "rs" ? "rsSkipStack" : "skipStack";
        if (state[skipKey].length === 0) {
          // 後回しスタックが空 → キューの末尾カードを先頭に循環
          const cardsKey = source === "furima" ? "furimaCards" : source === "desc" ? "descCards" : source === "rt" ? "rtCards" : source === "rs" ? "rsCards" : "cards";
          if (state[cardsKey].length <= 1) {
            // カードが1枚以下 → バウンスだけ
            el.style.transform = "";
            flags.forEach(f => f.style.opacity = 0);
            el.classList.add("card--bounce");
            el.addEventListener("animationend", () => el.classList.remove("card--bounce"), { once: true });
            return;
          }
          finishVerticalSwipe(el, card, "down-loop", source);
          return;
        }
      }
      finishVerticalSwipe(el, card, dir, source);
    } else {
      el.style.transform = "";
      flags.forEach(f => f.style.opacity = 0);
      // 2026-12-08：タップの判定を緩める（以前は8px動いたら不成立で、指のわずかなぶれで開かなかった）
      if (tapTile && absX < TAP_SLOP && absY < TAP_SLOP && Date.now() - tapStartAt < 600) {
        openPhotoViewerFromTile(tapTile);
      }
    }
    tapTile = null;
  }

  el.addEventListener("pointerdown", e => {
    if (e.target.closest(".copy-btn, .keepa-reload-btn, .link-btn, .no-swipe")) return;
    if (state.swipeBlocked) return; // 理由選択中はスワイプ不可
    tapTile = e.target.closest(".thumb-tile");
    tapStartAt = Date.now();
    el.setPointerCapture(e.pointerId);
    onStart(e.clientX, e.clientY);
  });
  el.addEventListener("pointermove", e => onMove(e.clientX, e.clientY));
  el.addEventListener("pointerup", onEnd);
  el.addEventListener("pointercancel", onEnd);
}

function finishSwipe(el, card, direction, source) {
  source = source || "amacari";
  const isFurima = source === "furima";
  const isDesc   = source === "desc";
  const isRt     = source === "rt";
  const isRs     = source === "rs";
  const flyX = direction === "right" ? window.innerWidth : -window.innerWidth;
  el.classList.add("flying");
  el.style.transform = `translateX(${flyX}px)`;
  el.style.opacity = "0";

  setTimeout(() => {
    el.remove();
    // 2026-12-24：全部タブでは後回し（隠している分）のカードも判定できるので、そちらからも外す
    if (LATE_SRC[source]) {
      const lk = LATE_SRC[source].late;
      state[lk] = (state[lk] || []).filter(c => c.row !== card.row);
    }
    if (isFurima) {
      state.furimaCards = state.furimaCards.filter(c => c.row !== card.row);
    } else if (isDesc) {
      state.descCards = state.descCards.filter(c => c.row !== card.row);
    } else if (isRt) {
      state.rtCards = state.rtCards.filter(c => c.row !== card.row);
    } else if (isRs) {
      state.rsCards = state.rsCards.filter(c => c.row !== card.row);
    } else {
      state.cards = state.cards.filter(c => c.row !== card.row);
    }
    if (direction === "right") {
      openPurchaseModal(card, source);
    } else {
      openReasonModal(card, source);
    }
    if (isFurima) renderFurimaStack();
    else if (isDesc) renderDescStack();
    else if (isRt) renderRtStack();
    else if (isRs) renderRsStack();
    else renderStack();
  }, 220);
}

// 上スワイプ＝後回し（末尾に送る）／下スワイプ＝後回しを呼び戻す or 末尾から循環
// シートへの書き込みは行わず、画面内の表示順だけを変える
function finishVerticalSwipe(el, card, direction, source) {
  source = source || "amacari";
  const isFurima = source === "furima";
  const isDesc   = source === "desc";
  const isRt     = source === "rt";
  const isRs     = source === "rs";
  const flyY = (direction === "up" || direction === "down-loop") ? -window.innerHeight : window.innerHeight;
  el.style.transform = `translateY(${flyY}px)`;
  el.style.opacity = "0";

  setTimeout(() => {
    el.remove();
    const cardsKey = isFurima ? "furimaCards" : isDesc ? "descCards" : isRt ? "rtCards" : isRs ? "rsCards" : "cards";
    const skipKey  = isFurima ? "furimaSkipStack" : isDesc ? "descSkipStack" : isRt ? "rtSkipStack" : isRs ? "rsSkipStack" : "skipStack";
    if (direction === "up") {
      state[cardsKey] = state[cardsKey].filter(c => c.row !== card.row);
      state[cardsKey].push(card);
      state[skipKey].push(card);
    } else if (direction === "down-loop") {
      const last = state[cardsKey][state[cardsKey].length - 1];
      state[cardsKey] = state[cardsKey].slice(0, -1);
      state[cardsKey].unshift(last);
    } else {
      const prev = state[skipKey].pop();
      if (prev) {
        state[cardsKey] = state[cardsKey].filter(c => c.row !== prev.row);
        state[cardsKey].unshift(prev);
      }
    }
    if (isFurima) renderFurimaStack();
    else if (isDesc) renderDescStack();
    else if (isRt) renderRtStack();
    else if (isRs) renderRsStack();
    else renderStack();
  }, 220);
}

// ---------- 出品制限確認 ----------

async function handleCheckRestrictionClick(e) {
  const btn = e.target.closest(".link-check-restriction");
  if (!btn) return;
  e.stopPropagation();
  const asin = btn.dataset.asin;
  if (!asin) { alert("ASINが取得できませんでした。"); return; }
  const original = btn.textContent;
  btn.textContent = "確認中…";
  btn.disabled = true;
  try {
    const data = await gasFetch("checkRestriction", { asin });
    if (!data.ok) {
      alert("確認に失敗しました：" + (data.error || "不明なエラー"));
    } else if (data.restricted) {
      alert(`⚠️ 出品制限あり\n理由：${data.reasonCode || "不明"}\n${data.message || ""}`);
    } else {
      alert("✅ 出品制限なし（出品可能）");
    }
  } catch (err) {
    alert("確認に失敗しました。通信状況を確認してください。");
  } finally {
    btn.textContent = original;
    btn.disabled = false;
  }
}

els.stack.addEventListener("click", handleCheckRestrictionClick);
els.rtStack.addEventListener("click", handleCheckRestrictionClick);
els.rsStack.addEventListener("click", handleCheckRestrictionClick);
els.descStack.addEventListener("click", handleCheckRestrictionClick);
els.furimaStack.addEventListener("click", handleCheckRestrictionClick);

// ---------- 型番通報 ----------
// 2026-09-14追加：精査中に「この型番はおかしい」と気づいても、後でまとめて
// 伝えようとすると忘れてしまうとの指摘を受け、その場でワンタップ記録できる
// ボタンを追加。判定操作とは独立で、押しても却下・仕入れ対象にはならない。
async function handleReportModelClick(e) {
  const btn = e.target.closest(".link-report-model");
  if (!btn) return;
  e.stopPropagation();
  const model = btn.dataset.model;
  const asin = btn.dataset.asin;
  const name = btn.dataset.name;
  const url = btn.dataset.url;
  const original = btn.textContent;
  btn.textContent = "送信中…";
  btn.disabled = true;
  try {
    await gasPost("reportModel", { model, asin, name, mercari_url: url });
    btn.textContent = "✅ 報告済み";
  } catch (err) {
    btn.textContent = "⚠ 失敗";
    btn.disabled = false;
    setTimeout(() => { btn.textContent = original; }, 2000);
  }
}

els.stack.addEventListener("click", handleReportModelClick);
els.rtStack.addEventListener("click", handleReportModelClick);
els.rsStack.addEventListener("click", handleReportModelClick);
els.descStack.addEventListener("click", handleReportModelClick);

// ---------- 型番除外報告（FRタブ専用） ----------
// 2026-09-16追加：FR（フリマウォッチ常時監視）タブでノイズ型番に気づいたら、
// reportModel（後日まとめて人力判断）とは別に、即座に除外を確定できるように
// する。押した型番はexport_frima.pyの次回CSV生成から自動的に除外される。
// 判定操作とは独立で、押しても却下・仕入れ対象にはならない。
async function handleExcludeFurimaModelClick(e) {
  const btn = e.target.closest(".link-exclude-model");
  if (!btn) return;
  e.stopPropagation();
  const model = btn.dataset.model;
  const original = btn.textContent;
  btn.textContent = "送信中…";
  btn.disabled = true;
  try {
    await gasPost("excludeFurimaModel", { model });
    btn.textContent = "✅ 除外済み";
  } catch (err) {
    btn.textContent = "⚠ 失敗";
    btn.disabled = false;
    setTimeout(() => { btn.textContent = original; }, 2000);
  }
}

els.furimaStack.addEventListener("click", handleExcludeFurimaModelClick);

// ---------- ASIN修正 ----------

els.stack.addEventListener("click", e => {
  const btn = e.target.closest(".link-asin-fix");
  if (!btn) return;
  e.stopPropagation();
  const row = Number(btn.dataset.row);
  const card = state.cards.find(c => c.row === row);
  if (!card) return;
  openAsinFix(card, "amacari");
});

function openAsinFix(card, src) {
  state.pendingAsinFixSrc = src;
  state.pendingAsinFix = card;
  els.asinFixOld.textContent = card.asin;
  els.asinFixNew.value = "";
  els.asinFixPrice.value = card.amazon_price || "";
  els.asinFixModal.classList.remove("hidden");
}

document.getElementById("asin-fix-submit").addEventListener("click", async () => {
  const card = state.pendingAsinFix;
  if (!card) return;
  const newAsin = els.asinFixNew.value.trim().toUpperCase();
  const newPrice = Math.round(Number(els.asinFixPrice.value));
  if (!newAsin || !newPrice) { alert("ASINとAmazon価格を両方入力してください"); return; }
  // 2026-09-11：pmaxを純粋な損益分岐点（Amazon価格-手数料）に変更
  const oldFee = Math.max(Math.round(Number(card.amazon_price) - Number(card.pmax)), 450);
  const newPmax = Math.round(newPrice - oldFee);
  await gasPost("saveAsinCorrection", {
    row: card.row, model: card.model,
    old_asin: card.asin, new_asin: newAsin,
    amazon_price: newPrice, pmax: newPmax,
  });
  // 2026-12-24：全部タブ（RTのカード・後回しのカード）からも開けるので、元の山と後回しの両方から外す
  const src = state.pendingAsinFixSrc || "amacari";
  dropFromPool(src, card);
  state.pendingAsinFix = null;
  els.asinFixModal.classList.add("hidden");
  rerenderSource(src);
});

document.getElementById("asin-fix-cancel").addEventListener("click", () => {
  state.pendingAsinFix = null;
  els.asinFixModal.classList.add("hidden");
});

// ---------- 判定の送信 ----------

async function judge(card, judgment, reason, source) {
  source = source || "amacari";
  const isFurima = source === "furima";
  const isDesc   = source === "desc";
  const isRt     = source === "rt";
  const isRs     = source === "rs";
  const action = isFurima ? "furimaJudge" : isDesc ? "descJudge" : "judge";
  if (source === "amacari") markJudgedRecent(card);
  planNoteJudgment(card, judgment);
  allNoteJudged(card, source, judgment);
  try {
    await gasPost(action, { row: card.row, url: card.mercari_url || card.url, judgment, reason });
    if (judgment === "却下") {
      if (isFurima) {
        state.furimaLastRejected = card;
        els.furimaUndoBtn.disabled = false;
      } else if (isDesc) {
        state.descLastRejected = card;
        els.descUndoBtn.disabled = false;
      } else if (isRt) {
        state.rtLastRejected = card;
        els.rtUndoBtn.disabled = false;
      } else if (isRs) {
        state.rsLastRejected = card;
        els.rsUndoBtn.disabled = false;
      } else {
        state.lastRejected = card;
        els.undoBtn.disabled = false;
      }
    }
    if (judgment === "仕入れ対象") refreshPendingPurchaseBadge();
    allUpdateUndoBtn();
  } catch (e) {
    // 2026-11-24変更：以前はalertを出して判定を捨てていた（スワイプが保存されないまま消える）。
    // 端末に保存して、通信が戻ったら自動で送り直す。
    enqueueFailedSave(action, { row: card.row, url: card.mercari_url || card.url, judgment, reason }, e);
  }
}

// ---------- 保存に失敗した判定の再送 ----------
const SAVE_QUEUE_KEY = "amacari_save_queue";

function readSaveQueue() {
  try { return JSON.parse(localStorage.getItem(SAVE_QUEUE_KEY) || "[]"); } catch (e) { return []; }
}
function writeSaveQueue(q) {
  try { localStorage.setItem(SAVE_QUEUE_KEY, JSON.stringify(q)); } catch (e) {}
}

function enqueueFailedSave(action, body, err) {
  const q = readSaveQueue();
  q.push({ action, body, at: Date.now() });
  writeSaveQueue(q);
  const msg = err && err.message ? `（${err.name || "Error"}: ${err.message}）` : "";
  showToast(`保存待ち ${q.length}件：自動で送り直します${msg}`, true);
  scheduleSaveRetry(15000);
}

let saveRetryTimer = null;
let saveFlushing = false;
function scheduleSaveRetry(ms) {
  clearTimeout(saveRetryTimer);
  saveRetryTimer = setTimeout(flushSaveQueue, ms);
}

async function flushSaveQueue() {
  if (saveFlushing) return;
  let q = readSaveQueue();
  if (!q.length) return;
  saveFlushing = true;
  try {
    while (q.length) {
      const item = q[0];
      try {
        await gasPost(item.action, item.body);
      } catch (e) {
        showToast(`保存待ち ${q.length}件：まだ送れません。少ししたら再送します`, true);
        scheduleSaveRetry(30000);
        return;
      }
      q = readSaveQueue();
      q.shift();
      writeSaveQueue(q);
    }
    showToast("保存待ちだった判定をすべて保存しました");
  } finally {
    saveFlushing = false;
  }
}

window.addEventListener("online", () => scheduleSaveRetry(1000));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") scheduleSaveRetry(1000);
});
scheduleSaveRetry(3000);

async function undoLastReject(source) {
  source = source || "amacari";
  const isFurima = source === "furima";
  const isDesc   = source === "desc";
  const isRt     = source === "rt";
  const isRs     = source === "rs";
  const card   = isFurima ? state.furimaLastRejected : isDesc ? state.descLastRejected : isRt ? state.rtLastRejected : isRs ? state.rsLastRejected : state.lastRejected;
  if (!card) return;
  if (card._watched) return undoWatch(card, source); // 2026-11-26：直前が様子見なら様子見を解除
  const btn    = isFurima ? els.furimaUndoBtn : isDesc ? els.descUndoBtn : isRt ? els.rtUndoBtn : isRs ? els.rsUndoBtn : els.undoBtn;
  const action = isFurima ? "furimaUndo" : isDesc ? "descUndo" : "undo";
  btn.disabled = true;
  try {
    await gasPost(action, { row: card.row, url: card.mercari_url || card.url });
    allNoteUndone(card, source);
    if (isFurima) {
      state.furimaLastRejected = null;
      state.furimaCards.unshift(card);
      renderFurimaStack();
    } else if (isDesc) {
      state.descLastRejected = null;
      state.descCards.unshift(card);
      renderDescStack();
    } else if (isRt) {
      state.rtLastRejected = null;
      state.rtCards.unshift(card);
      renderRtStack();
    } else if (isRs) {
      state.rsLastRejected = null;
      state.rsCards.unshift(card);
      renderRsStack();
    } else {
      state.lastRejected = null;
      try {
        const m = readJudgedRecent();
        delete m[cardKey(card)];
        localStorage.setItem(JUDGED_KEY, JSON.stringify(m));
      } catch (e) {}
      state.cards.unshift(card);
      renderStack();
    }
  } catch (e) {
    alert("巻き戻しに失敗しました。");
    btn.disabled = false;
  }
}

// ---------- 却下理由モーダル ----------
// 2026-11-26：旧「不一致」を分けたもの（旧名も含める）
// 2026-11-26：「型番の偶然一致」も追加（「色・サイズ・容量違い」は紐付けの誤りではないので入れない）
const MISMATCH_REASONS = ["不一致", "型番違い", "部品・付属品だけ", "互換品・他社品", "型番の偶然一致"];

// 2026-11-26：様子見（売れ行き待ち）。仕入れたばかりで売れ行きが分からない商品を、却下にも仕入候補にもせず流す。
//   この出品は3日間出さない（11/29に14→3日・Code.gs WATCH_DAYS_）／同じASINの別出品は⭐優先から外して「様子見中」の印（Code.gs readWatchList_）。
//   使いすぎて仕入れ対象が目減りしないよう、ボタンは仕入れ実績のあるASIN（AR・RT）のカードだけに出す。
function canWatch(card, source) {
  // 11/27 ユーザー要望で常に表示（AR・RT）。以前は過去に仕入れ対象/購入済みのASINだけだった
  return source === "amacari" || source === "rt";
}

async function watchCard(card, source) {
  if (source === "amacari") markJudgedRecent(card);
  planNoteJudgment(card, "様子見");
  allNoteJudged(card, source, "様子見");
  const d = new Date(Date.now() + 14 * 864e5);
  const untilLocal = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  // 画面にいる同じASINのカードも、その場で優先から外す（次の読み込みからはGAS側で外れる）。
  // 巻き戻しで元に戻せるよう、外す前の状態を覚えておく
  [state.cards, state.rtCards || []].forEach(list => list.forEach(c => {
    if (c.asin !== card.asin || c.watch_until) return;
    c._preWatch = { priority: c.priority, priority_reason: c.priority_reason };
    c.priority = false;
    c.priority_reason = "";
    c.watch_until = untilLocal;
  }));
  // 巻き戻しボタンで取り消せるようにする（undoLastReject が card._watched を見て unwatch を送る）
  card._watched = true;
  if (source === "rt") { state.rtLastRejected = card; els.rtUndoBtn.disabled = false; renderRtStack(); }
  else { state.lastRejected = card; els.undoBtn.disabled = false; renderStack(); }
  const price = Number(card.mercari_price);
  try {
    const res = await gasPost("watch", {
      row: card.row, asin: card.asin, url: card.mercari_url,
      name: card.name, price, diff: Number(card.pmax) * setQty(card) - price, image_url: card.image_url || "",
    });
    const r = await res.json();
    if (!r.ok) throw new Error(r.error || "保存に失敗しました");
    showToast(`⏸ ${formatWatchUntil(r.until)}まで様子見にしました。同じ商品の別出品は優先から外れます（巻き戻しで取り消せます）`);
  } catch (e) {
    showToast(`様子見の保存に失敗：${e.message}。次に読み込むとこの出品がまた出ます`, true);
  }
}

// 巻き戻し：様子見を解除して、カードと同じASINの優先を元に戻す
async function undoWatch(card, source) {
  const isRt = source === "rt";
  const btn = isRt ? els.rtUndoBtn : els.undoBtn;
  btn.disabled = true;
  try {
    const res = await gasPost("unwatch", { row: card.row, asin: card.asin, url: card.mercari_url, undo: true });
    const r = await res.json();
    if (!r.ok) throw new Error(r.error || "");
  } catch (e) {
    showToast("様子見の取り消しに失敗しました", true);
    btn.disabled = false;
    return;
  }
  delete card._watched;
  allNoteUndone(card, source);
  [state.cards, state.rtCards || []].forEach(list => list.forEach(c => {
    if (c.asin !== card.asin || !c._preWatch) return;
    c.priority = c._preWatch.priority;
    c.priority_reason = c._preWatch.priority_reason;
    delete c.watch_until;
    delete c._preWatch;
  }));
  try {
    const log = readPlanLog();
    if (log.ev) { delete log.ev[cardKey(card)]; writePlanLog(log); }
  } catch (e) {}
  if (isRt) {
    state.rtLastRejected = null;
    state.rtCards.unshift(card);
    renderRtStack();
  } else {
    state.lastRejected = null;
    try {
      const m = readJudgedRecent();
      delete m[cardKey(card)];
      localStorage.setItem(JUDGED_KEY, JSON.stringify(m));
    } catch (e) {}
    state.cards.unshift(card);
    renderStack();
  }
  showToast("様子見を取り消しました");
}

function formatWatchUntil(s) {
  const m = /^\d{4}-(\d{2})-(\d{2})/.exec(String(s || ""));
  return m ? `${Number(m[1])}/${Number(m[2])}` : "";
}

document.getElementById("reason-watch-btn").addEventListener("click", () => {
  const card = state.pendingReject;
  const source = state.pendingRejectSource;
  closeReasonModal();
  if (card) watchCard(card, source);
});

function openReasonModal(card, source) {
  state.pendingReject = card;
  state.pendingRejectSource = source || "amacari";
  document.getElementById("reason-watch-btn").classList.toggle("hidden", !canWatch(card, state.pendingRejectSource));
  els.otherInput.classList.add("hidden");
  els.modal.classList.remove("is-other");
  els.otherText.value = "";
  els.modal.classList.remove("hidden");
}

function reportGenericModel(card) {
  if (!card || !card.model) return;
  gasPost("reportModel", { model: card.model, asin: card.asin, name: card.name, mercari_url: card.mercari_url }).catch(err => {
    console.error("型番通報に失敗:", err);
  });
}

function closeReasonModal() {
  state.pendingReject = null;
  state.swipeBlocked = false;
  els.modal.classList.add("hidden");
}

// 2026-12-06：iPhoneで理由ボタンが2回押さないと反応しないことが多い（ユーザー指摘）。理由の画面は中でスクロールする枠で、
//   iOSはその枠の最初のタップを「スクロールを止める」操作として飲み込み、clickが出ないことがある。
//   → 指を離した瞬間（touchend）に直接判定する。動かした距離が小さい時だけ（スクロールは押した扱いにしない）。
//   touchendでpreventDefaultして、閉じた後に下のカードへclickが抜けないようにする。マウスは従来どおりclick。
let reasonTouch = null;
els.reasonGrid.addEventListener("touchstart", e => {
  const t = e.touches[0];
  reasonTouch = { btn: e.target.closest(".reason-btn"), x: t.clientX, y: t.clientY };
}, { passive: true });
els.reasonGrid.addEventListener("touchend", e => {
  const s = reasonTouch;
  reasonTouch = null;
  if (!s || !s.btn) return;
  const t = e.changedTouches[0];
  if (Math.abs(t.clientX - s.x) > 10 || Math.abs(t.clientY - s.y) > 10) return; // スクロールだった
  if (e.target.closest(".reason-btn") !== s.btn) return;
  e.preventDefault();
  handleReasonButton(s.btn);
}, { passive: false });
els.reasonGrid.addEventListener("click", e => {
  const btn = e.target.closest(".reason-btn");
  if (!btn) return;
  handleReasonButton(btn);
});

function handleReasonButton(btn) {
  if (btn.id === "reason-other-btn") {
    // 2026-11-26：理由ボタンを隠して入力欄だけにする（iPhoneでキーボードに隠れてスクロールが必要だったため）
    els.modal.classList.add("is-other");
    els.otherInput.classList.remove("hidden");
    els.otherText.focus();
    return;
  }
  const card = state.pendingReject;
  const source = state.pendingRejectSource;
  const reason = btn.dataset.reason;
  closeReasonModal();
  if (!card) return;
  judge(card, "却下", reason, source);
  // 2026-12-03：規格名は型番そのものがノイズなので、型番通報も送る（後でcleanup_list.pyのルールに足す）
  if (reason === "汎用語・規格名") reportGenericModel(card);
  // 2026-10-23追加：「価格変動」「不一致」は却下に加えて、後から自動で
  // 再調査できるようバックエンドのキュー／シートに積んでおく（バックグラウンド
  // 処理なのでここでは待たず、失敗してもconsoleログのみ）。
  if (reason === "価格変動") {
    gasPost("recheckPrice", { asin: card.asin, model: card.model }).catch(err => {
      console.error("価格再調査キューの登録に失敗:", err);
    });
  } else if (MISMATCH_REASONS.includes(reason)) {
    // 2026-11-26：旧「不一致」を3つに分けた。どれも今までどおり不一致再検証に回す
    gasPost("flagMismatchReview", {
      asin: card.asin, model: card.model, name: card.name, mercari_url: card.mercari_url, reason,
    }).catch(err => {
      console.error("不一致再検証キューの登録に失敗:", err);
    });
    // 2026-11-26：型番の偶然一致（車の型式・ガンダム機体名等）は型番そのものがノイズなので、型番通報も送る
    if (reason === "型番の偶然一致" && card.model) {
      gasPost("reportModel", { model: card.model, asin: card.asin, name: card.name, mercari_url: card.mercari_url }).catch(err => {
        console.error("型番通報に失敗:", err);
      });
    }
  }
}

els.otherSubmit.addEventListener("click", () => {
  const card = state.pendingReject;
  const source = state.pendingRejectSource;
  const text = els.otherText.value.trim() || "その他";
  closeReasonModal();
  if (card) judge(card, "却下", text, source);
  if (card && /汎用|規格/.test(text)) reportGenericModel(card);
});
// キーボードの確定（改行）キーでも記録する。日本語の変換確定中（isComposing）は無視
els.otherText.addEventListener("keydown", e => {
  if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    els.otherSubmit.click();
  }
});

// ---------- 仕入れ状況モーダル（2026-09-02追加） ----------
// 右スワイプ直後に「仕入確定／仕入候補／キャンセル」を選ばせる。
// 「儲かりそうだが即決できない」商品が却下理由(利益少ない等)に紛れ込んでいた問題への対応。
// 仕入確定→即「購入済み」、仕入候補→「仕入れ対象」＋理由欄に「仕入候補」タグを付与し、
// 仕入候補タブ側で後から見分けられるようにする。既存のjudge()をそのまま使うため
// GAS側の変更は不要（judgment/reason列に書き込むだけの汎用APIのため）。

// 2026-11-22追加：仕入確定のとき、支払額・数量・出品者名（メルカリのみ手入力）を入れてもらい、
// 売上管理シートの今月のシートへ1行記録する（Code.gs recordPurchaseToSales_）。
// mode "archive"：仕入候補タブの「購入済みにする」から開いたとき（仕入候補ボタンは隠す）。
function cardListingUrl(card) { return card.mercari_url || card.url || ""; }
function cardPaidPrice(card) { return Number(card.mercari_price ?? card.price) || ""; }
// 2026-12-30：セット品は1個あたりの値段と個数を最初から入れる。数量がいつも1で始まり、2個分の代金が
// 1個の下代として記録・出品されていた（VVD-50・AD-DPDVA01・UXNR8GW）。売上管理シートの下代とSKUは1個あたり。
function cardUnitPaid(card) { const p = cardPaidPrice(card); return p ? Math.round(p / setQty(card)) : ""; }
function updatePurchaseTotal() {
  const el = document.getElementById("purchase-total");
  if (!el) return;
  const card = state.pendingPurchase;
  const price = Number(document.getElementById("purchase-price").value) || 0;
  const n = Math.max(1, Number(document.getElementById("purchase-qty").value) || 1);
  const setN = card ? setQty(card) : 1;
  if (!card || (n < 2 && setN < 2)) { el.classList.add("hidden"); el.textContent = ""; return; }
  const listed = Number(cardPaidPrice(card)) || 0;
  let text = `${setN > 1 ? `📦 ${setN}個セット：` : ""}1個 ${formatYen(price)} × ${n}個 ＝ 支払いの合計 ${formatYen(price * n)}`;
  // 合計額を1個あたりの欄に入れてしまった時に気づけるように（丸めの誤差は見逃す）
  if (setN > 1 && listed && price * n > listed + n) text += `　⚠ 出品価格 ${formatYen(listed)} より高くなっています。1個あたりの値段ですか？`;
  if (setN > 1 && n < setN) text += `　⚠ 数量がセットの個数より少ないです`;
  el.textContent = text;
  el.classList.remove("hidden");
}
document.getElementById("purchase-price").addEventListener("input", updatePurchaseTotal);
document.getElementById("purchase-qty").addEventListener("input", updatePurchaseTotal);

function todayYmd() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function openPurchaseModal(card, source, mode) {
  state.pendingPurchase = card;
  state.pendingPurchaseSource = source || "amacari";
  state.pendingPurchaseMode = mode || "swipe";
  const url = cardListingUrl(card);
  const isMercari = !/paypayfleamarket|fril\.jp/.test(url);
  document.getElementById("purchase-price").value = cardUnitPaid(card);
  document.getElementById("purchase-qty").value = setQty(card);
  updateQtyWarn();
  updatePurchaseTotal();
  // 2026-12-21追加：出品価格（空欄なら自動）。前の商品の値が残らないよう毎回空にする
  const sellEl = document.getElementById("purchase-sell-price");
  sellEl.value = "";
  sellEl.placeholder = card.amazon_price ? `カートが無ければ ¥${Number(card.amazon_price).toLocaleString()} になります` : "";
  // 2026-11-23追加：仕入れ日（初期値は今日）。後からまとめて記録するときに実際に買った日へ変える
  const dateEl = document.getElementById("purchase-date");
  dateEl.value = todayYmd();
  dateEl.max = todayYmd();
  document.getElementById("purchase-seller").value = "";
  document.getElementById("purchase-seller-wrap").classList.toggle("hidden", !isMercari);
  fillSellerSuggestions();
  const archive = state.pendingPurchaseMode === "archive";
  document.getElementById("purchase-title").textContent = archive ? "購入済みにして記録" : "仕入れの状況は？";
  document.getElementById("purchase-candidate-btn").classList.toggle("hidden", archive);
  document.getElementById("purchase-modal").classList.remove("hidden");
}

function closePurchaseModal() {
  state.pendingPurchase = null;
  state.swipeBlocked = false;
  document.getElementById("purchase-modal").classList.add("hidden");
}

let toastTimer = null;
function showToast(text, isError) {
  const el = document.getElementById("toast");
  el.textContent = text;
  el.classList.toggle("is-error", !!isError);
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), isError ? 8000 : 5000);
}

async function recordPurchase(card, source, input) {
  const body = {
    key: `${source}:${card.kind ? card.kind + ":" : ""}${card.row}:${card.asin}`,
    asin: card.asin,
    url: cardListingUrl(card),
    name: card.name,
    amazon_price: card.amazon_price,
    price: input.price,
    qty: input.qty,
    seller: input.seller,
    date: input.date,
    sell_price: input.sellPrice || "",
  };
  try {
    const res = await gasPost("recordPurchase", body);
    const r = await res.json();
    if (!r.ok) throw new Error(r.error || "記録に失敗しました");
    const priceIgnored = input.sellPrice && Number(r.sellPrice) !== input.sellPrice;
    if (!r.duplicate) {
      const isToday = input.date === todayYmd() && Number.isFinite(Number(r.profit));
      const before = isToday ? planTodayProfit().total : 0;
      planNoteBought(cardKey(card), r.profit, input.date);
      if (isToday) planCelebrate(realProfit(r.profit), before, planTodayProfit().total);
    }
    // 2026-12-01追加：Amazonへの出品登録の結果（Code.gs createAmazonListing_）
    const L = r.listing;
    const listingText = !L ? "" : L.ok
      ? `／Amazonに出品済み（SKU ${L.sku}・¥${Number(r.sellPrice).toLocaleString()}）`
      : `／Amazon出品は失敗：${L.message}（セラーセントラルで登録してください）`;
    showToast(priceIgnored ? `入れた出品価格 ¥${input.sellPrice.toLocaleString()} ではなく ¥${Number(r.sellPrice).toLocaleString()} で記録されています。売上管理シートとセラーセントラルを直してください` :
      r.duplicate ? "売上管理シートには記録済みです" :
      `売上管理シート ${r.sheet}${r.created ? "（新しく作成）" : ""}${r.day ? `・${r.day}日` : ""} の${r.row}行目に記録・想定利益 ¥${Math.round(r.profit).toLocaleString()}（実売見込み ¥${Math.round(realProfit(r.profit)).toLocaleString()}）${listingText}`,
      !!(priceIgnored || (L && !L.ok)));
  } catch (e) {
    showToast(`売上管理シートへの記録に失敗：${e.message}。シートに手で記入してください`, true);
  }
}

// 2026-11-24追加：メルカリの出品者名はサーバー側で取れないので、入力を楽にする。
// ①「貼り付け」ボタン（メルカリでコピーした名前をそのまま入れる。iOSは「ペースト」の確認が出る）
// ②この端末で過去に入れた名前を候補に出す（同じ出品者からのリピート用・新しい順に最大50件）
const SELLER_HISTORY_KEY = "amacari_seller_history";
function loadSellerHistory() {
  try { return JSON.parse(localStorage.getItem(SELLER_HISTORY_KEY) || "[]"); } catch (e) { return []; }
}
function rememberSeller(name) {
  if (!name) return;
  try {
    const list = [name].concat(loadSellerHistory().filter(n => n !== name)).slice(0, 50);
    localStorage.setItem(SELLER_HISTORY_KEY, JSON.stringify(list));
  } catch (e) { /* 保存できなくても記録には影響しない */ }
}
function fillSellerSuggestions() {
  const dl = document.getElementById("purchase-seller-list");
  dl.innerHTML = "";
  loadSellerHistory().forEach(n => {
    const opt = document.createElement("option");
    opt.value = n;
    dl.appendChild(opt);
  });
}
document.getElementById("purchase-seller-paste").addEventListener("click", async () => {
  const input = document.getElementById("purchase-seller");
  try {
    const text = await navigator.clipboard.readText();
    // コピーした範囲に改行や余計な空白が混ざっても、1行目だけを名前として使う
    const name = String(text || "").split(/\r?\n/).map(s => s.trim()).find(s => s) || "";
    if (name) input.value = name.slice(0, 60);
    else showToast("クリップボードが空です", true);
  } catch (e) {
    input.focus();
    showToast("貼り付けできませんでした。欄を長押しして「ペースト」を選んでください", true);
  }
});

function readPurchaseInputs(card) {
  const price = Number(document.getElementById("purchase-price").value) || cardUnitPaid(card);
  const qty = Math.max(1, Number(document.getElementById("purchase-qty").value) || 1);
  const seller = document.getElementById("purchase-seller").value.trim();
  const sellPrice = Math.round(Number(document.getElementById("purchase-sell-price").value) || 0);
  const date = document.getElementById("purchase-date").value || todayYmd();
  rememberSeller(seller);
  return { price, qty, seller, date, sellPrice };
}

document.getElementById("purchase-confirm-btn").addEventListener("click", async () => {
  const card = state.pendingPurchase;
  const source = state.pendingPurchaseSource;
  const mode = state.pendingPurchaseMode;
  const input = card ? readPurchaseInputs(card) : null;
  closePurchaseModal();
  if (!card) return;
  if (mode === "archive") {
    const li = els.archiveList.querySelector(`.archive-item[data-key="${archiveKey(card)}"]`);
    try {
      await gasPost("purchased", { row: card.row, kind: card.kind || "hits", date: input.date });
      refreshPendingPurchaseBadge();
      dropArchiveItem(archiveKey(card));
      // 2026-12-03：プランの📌キープ中から仕入確定したときも一覧から消す
      updatePlanTabBadge();
      if (dashData && !document.getElementById("plan-body").closest(".hidden")) renderPlan();
      if (li) {
        const group = li.closest(".archive-group");
        li.remove();
        if (group && !group.querySelector(".archive-item")) group.remove();
      }
    } catch (e) {
      alert("更新に失敗しました。");
      return;
    }
  } else {
    judge(card, "購入済み", "", source);
  }
  recordPurchase(card, source, input);
});

document.getElementById("purchase-candidate-btn").addEventListener("click", () => {
  const card = state.pendingPurchase;
  const source = state.pendingPurchaseSource;
  closePurchaseModal();
  if (card) judge(card, "仕入れ対象", "仕入候補", source);
});

document.getElementById("purchase-cancel-btn").addEventListener("click", () => {
  const card = state.pendingPurchase;
  const source = state.pendingPurchaseSource;
  const mode = state.pendingPurchaseMode;
  closePurchaseModal();
  if (!card || mode === "archive") return; // 仕入候補タブから開いたときは何もしない
  // 判定せずカードを山の先頭に戻す
  returnCardToTop(card, source);
});

// 2026-12-24：判定せずにカードを山の先頭へ戻す（仕入れ状況・却下理由の画面で「戻る」を押したとき）。
// 全部タブでも先頭に戻す。以前は却下理由の「戻る」でカードが読み直すまで消えていた
function returnCardToTop(card, source) {
  const cardsKey = source === "furima" ? "furimaCards" : source === "desc" ? "descCards" : source === "rt" ? "rtCards" : source === "rs" ? "rsCards" : "cards";
  if (!state[cardsKey].some(c => c.row === card.row)) state[cardsKey].unshift(card);
  if (ALL_SRCS.includes(source)) allState.topKey = allKey(source, card);
  rerenderSource(source);
}

// ---------- アーカイブ ----------

// 2026-11-22改善：値段・差益・経過日数を表示し、同じ商品（ASIN）をまとめ、
// 差益が大きく新しいものから並べる。先頭に合計（1商品1個として数えた見込み差益）を出す。
// 売上管理シートと照合して自動で購入済みにした分は、上にお知らせを出す（Code.gs reconcilePurchasesWithSales_）。
function archiveAgeDays(dateStr) {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  const t = new Date(); t.setHours(0, 0, 0, 0);
  return Math.round((t - d) / 864e5);
}

function archiveAgeLabel(days) {
  if (days == null) return "";
  return days === 0 ? "今日" : `${days}日前`;
}

// 仕入候補はhits・furima_hits・desc_hitsの3シートから来るため、行番号だけでは区別できない
// （2026-11-23）。GASが返すkey（"furima:5268"等）を使い、無い古い応答ではhitsとみなす。
function archiveKey(item) { return item.key || `hits:${item.row}`; }
function archiveSortMode() { return els.archiveSortSelect ? els.archiveSortSelect.value : "profit"; }
// 仕入候補にした時刻（GASのadded_at。古い応答では検知時刻）
function archiveAddedAt(item) { return item.added_at || item.date || ""; }

// 2026-12-05：仕入候補（キープ）の期限。ユーザー：値下げ交渉が通らなかったもの・とりあえずキープしたものは
//   気が進まず放置しがち。11/23〜12/3に仕入候補にして買えた33件は、24時間以内が28件・72時間以内が32件。
//   → 24時間で赤く上に出して決めてもらい、72時間たったら自動で見送り（却下「期限切れ（自動）」）。
const KEEP_DUE_HOURS = 24;
const KEEP_EXPIRE_HOURS = 72;
const KEEP_EXPIRE_REASON = "期限切れ（自動）";
// 交渉が通らずに見送ったもの。値下げされたら再表示する（Code.gs PRICE_SENSITIVE_REASONS_・server.py _JUDGED_PRICE_SENSITIVE）
const NEGO_FAIL_REASON = "交渉不成立";
function keepAgeHours(item) {
  const m = String(archiveAddedAt(item)).match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const t = new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
  return (Date.now() - t.getTime()) / 36e5;
}
function keepIsDue(item) {
  const h = keepAgeHours(item);
  return item.judgment === "仕入れ対象" && h != null && h >= KEEP_DUE_HOURS;
}
function keepDueLabel(item) {
  const h = keepAgeHours(item);
  if (h == null || h < KEEP_DUE_HOURS) return "";
  const left = Math.max(1, Math.ceil(KEEP_EXPIRE_HOURS - h));
  return `⏰ 買う／見送るを決めてください（あと${left}時間で自動見送り）`;
}
// 72時間を過ぎた仕入候補を見送りにする。画面からはすぐ外し、書き込みは裏で1件ずつ。
// 失敗した分は次に読み込んだときにまた対象になる。
let keepExpireRunning = false;
function expireStaleKeeps(items) {
  const isStale = i => i.judgment === "仕入れ対象" && (keepAgeHours(i) ?? 0) > KEEP_EXPIRE_HOURS;
  const stale = items.filter(isStale);
  if (!stale.length) return items;
  if (!keepExpireRunning) {
    keepExpireRunning = true;
    (async () => {
      let n = 0;
      for (const it of stale) {
        try {
          await gasPost(archiveJudgeAction(it), { row: it.row, url: it.mercari_url, judgment: "却下", reason: KEEP_EXPIRE_REASON, noLog: true });
          n++;
        } catch (e) { /* 次回の読み込みで再挑戦 */ }
      }
      keepExpireRunning = false;
      if (n) {
        showToast(`仕入候補にして${KEEP_EXPIRE_HOURS}時間たった ${n}件を見送りにしました`);
        refreshPendingPurchaseBadge();
      }
    })();
  }
  return items.filter(i => !isStale(i));
}
// 交渉NG：交渉しないこの値段のままでの数字を出し、買う／見送るの2択にする
function negoPanelHtml(item, buyAttr, skipAttr) {
  return `
    <div class="keep-nego">
      <div>交渉なし・この値段（${formatYen(item.mercari_price)}）のままでも：<b>差益 ${formatYen(archiveProfit(item))}</b> ／ 実利益率 ${formatPercent(archiveMargin(item))} ／ ROI ${formatPercent(archiveRoi(item))}</div>
      ${item.qs ? buyVerdictHtml(item, Math.floor(Number(item.pmax) - unitPrice(item)), Number(item.amazon_price)) : ""}
      <div class="keep-nego-sub">出品ページで今の値段を確かめてから決めてください。見送ると、値下げされたときにまたカードに出ます。</div>
      <div class="keep-nego-actions">
        <button ${buyAttr}>この値段で買う</button>
        <button ${skipAttr}>見送る</button>
      </div>
    </div>`;
}
// "2026-11-23 18:52" → "11/23 18:52"
function shortDateTime(s) {
  const m = String(s || "").match(/^\d{4}-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?/);
  return m ? `${+m[1]}/${+m[2]}${m[3] ? ` ${m[3]}:${m[4]}` : ""}` : "";
}
// ボタンで片付けた候補を、並び替え用に覚えている一覧からも外す
function dropArchiveItem(key) {
  if (state.archiveLastItems) state.archiveLastItems = state.archiveLastItems.filter(i => archiveKey(i) !== key);
}
// 2026-12-14：仕入候補の差益は売上管理シートの単利益と同じ式（Code.gs attachEstimatedProfit_：
//   72時間以内のカート価格・SP-APIの手数料・納品代行の外注費を引く）。無い古い応答はヒット時の diff。
// 2026-12-17：セット品は n個ぶんの合計で出す。GASの est_profit は「1個の売値−手数料−納品代行−セットの合計仕入れ値」
//   なので、仕入れ値を足し戻して1個の手取りにし、n倍してから引く。ヒット時の diff は1個あたり。
function archiveProfit(item) {
  const n = setQty(item), buy = Number(item.mercari_price);
  if (item.est_profit == null) return (Number(item.diff) || 0) * n;
  return n > 1 ? (Number(item.est_profit) + buy) * n - buy : Number(item.est_profit);
}
function archiveMargin(item) {
  if (item.est_profit == null) return item.real_margin;
  const n = setQty(item), sell = item.est_basis && Number(item.est_basis.sell);
  return n > 1 && sell ? Math.round(archiveProfit(item) / (sell * n) * 1000) / 10 : item.est_margin;
}
function archiveRoi(item) {
  const n = setQty(item), buy = Number(item.mercari_price);
  if (n > 1 && buy) return Math.round(archiveProfit(item) / buy * 1000) / 10;
  return item.est_profit != null ? item.est_roi : item.roi;
}
// ヒット時の差益と100円以上違うときだけ、何で変わったかを小さく添える
function archiveProfitNote(item) {
  const b = item.est_basis;
  if (item.est_profit == null || !b) return "";
  const n = setQty(item), hitDiff = (Number(item.diff) || 0) * n;
  if (Math.abs(hitDiff - archiveProfit(item)) < 100) return "";
  const price = b.cart ? `カート${formatYen(b.sell)}（${shortDateTime(b.cart_at)}）` : `Amazon${formatYen(b.sell)}`;
  return `<p class="archive-profit-note">ヒット時 ${formatYen(hitDiff)} → ${price}・納品代行${b.outsource}円${n > 1 ? `×${n}個` : ""}${b.large ? "（大型）" : ""}込み</p>`;
}
function archiveJudgeAction(item) {
  return item.kind === "furima" ? "furimaJudge" : item.kind === "desc" ? "descJudge" : "judge";
}

function archiveItemHtml(item) {
  const age = archiveAgeDays(item.date);
  const diff = archiveProfit(item);
  const purchased = item.judgment === "購入済み";
  // 2026-11-23：フリマ・発掘の仕入候補も出すようになったので、どのタブの候補か分かるようにする
  const kindLabel = item.kind === "furima" ? "フリマ" : item.kind === "desc" ? "発掘" : "";
  return `
    <li class="archive-item${purchased ? " is-purchased" : ""}${!purchased && keepIsDue(item) ? " keep-due" : ""}" data-key="${escapeAttr(archiveKey(item))}">
      ${item.image_url ? `<img class="archive-thumb" src="${escapeAttr(item.image_url)}" alt="">` : `<div class="archive-thumb"></div>`}
      <div class="archive-info">
        ${!purchased && keepIsDue(item) ? `<p class="keep-due-label">${keepDueLabel(item)}</p>` : ""}
        <p class="name">${kindLabel ? `<span class="archive-kind">${kindLabel}</span> ` : ""}${escapeHtml(item.name)}</p>
        <p class="archive-money">
          <span class="archive-price">${formatYen(item.mercari_price)}</span>
          <span class="archive-diff${diff >= 2000 ? " is-big" : ""}">差益 ${formatYen(diff)}${setQty(item) > 1 ? `（${setQty(item)}個分）` : ""}</span>
          <span class="archive-age${age != null && age >= 8 ? " is-old" : ""}">${archiveAgeLabel(age)}</span>
        </p>
        ${purchased ? "" : archiveProfitNote(item)}
        ${archiveSortMode() === "added" && !purchased
          ? `<p class="archive-added">追加 ${shortDateTime(archiveAddedAt(item))}${item.added_exact === false ? "ごろ" : ""}</p>`
          : ""}
        <p class="meta">実利益率 ${formatPercent(archiveMargin(item))} ／ ROI ${formatPercent(archiveRoi(item))} ／ ${escapeHtml(item.judgment)}${item.reason === "売上管理シートで確認" ? "（売上管理シートで確認）" : ""}</p>
      </div>
      <div class="archive-actions">
        <a class="${marketplaceInfo(item.mercari_url).cls}" href="${escapeAttr(item.mercari_url)}">${marketplaceInfo(item.mercari_url).label}で見る</a>
        <a class="link-monotracer" href="https://www.mono-tracer.com/#/product/${encodeURIComponent(item.asin)}">モノトレ</a>
        <a class="link-keepa" href="https://keepa.com/#!product/5-${encodeURIComponent(item.asin)}">Keepa</a>
        ${purchased
          ? `<button class="done" disabled>購入済み</button>`
          : `<button data-action="purchased">購入済みにする</button>
             <button data-action="nego-ng">交渉NG</button>
             <button data-action="purchased-norecord">購入済み（シート記入済み）</button>
             <button data-action="not-purchased">結局買わなかった</button>
             <button data-action="reject-archive">却下に戻す</button>`}
      </div>
    </li>`;
}

function renderArchive(items, autoMatched = []) {
  if (items.length === 0) {
    els.archiveList.innerHTML = "";
    els.archiveEmpty.textContent = "アーカイブされた商品はまだありません。";
    els.archiveEmpty.style.display = "block";
    return;
  }
  els.archiveEmpty.style.display = "none";
  state.archiveItems = new Map(items.map(i => [archiveKey(i), i]));

  // 仕入れ対象を同じASINでまとめる（ASINが無いものは1件ずつ）
  const pending = items.filter(i => i.judgment !== "購入済み");
  const purchased = items.filter(i => i.judgment === "購入済み");
  const groups = new Map();
  pending.forEach(i => {
    const key = i.asin || archiveKey(i);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  const byAdded = archiveSortMode() === "added";
  const list = Array.from(groups.values()).map(g => {
    g.sort(byAdded
      ? (a, b) => (archiveAddedAt(a) < archiveAddedAt(b) ? 1 : -1)
      : (a, b) => (Number(a.mercari_price) || 0) - (Number(b.mercari_price) || 0));
    const best = Math.max(...g.map(archiveProfit));
    const newest = g.reduce((s, i) => (i.date > s ? i.date : s), "");
    const added = g.reduce((s, i) => (archiveAddedAt(i) > s ? archiveAddedAt(i) : s), "");
    return { items: g, best, newest, added, age: archiveAgeDays(newest) };
  });
  list.forEach(g => { g.due = g.items.some(keepIsDue); });
  if (byAdded) {
    // 追加順：仕入候補にした時刻が新しいものを上に（同じ商品はまとめたまま、その中の一番新しい時刻で並べる）
    list.sort((a, b) => (a.added < b.added ? 1 : a.added > b.added ? -1 : 0));
  } else {
    // 差益が大きいものを上に。ただし8日以上前のもの（売れている可能性が高い）は下へ
    // 2026-12-05：24時間たって決めてほしいもの（⏰）は一番上へ
    list.sort((a, b) => {
      if (a.due !== b.due) return a.due ? -1 : 1;
      const ao = a.age != null && a.age >= 8, bo = b.age != null && b.age >= 8;
      if (ao !== bo) return ao ? 1 : -1;
      if (b.best !== a.best) return b.best - a.best;
      return a.newest < b.newest ? 1 : -1;
    });
  }

  const totalBest = list.reduce((s, g) => s + Math.max(0, g.best), 0);
  const fresh = list.filter(g => g.age == null || g.age < 8);
  const freshBest = fresh.reduce((s, g) => s + Math.max(0, g.best), 0);
  const summary = `
    <li class="archive-summary">
      <div class="archive-summary-main">候補 <strong>${list.length}商品</strong>（${pending.length}件）・見込み差益 <strong>${formatYen(totalBest)}</strong></div>
      <div class="archive-summary-sub">うち7日以内 ${fresh.length}商品・${formatYen(freshBest)}（同じ商品は1個として計算）</div>
    </li>`;
  const notice = autoMatched.length ? `
    <li class="archive-notice">✓ 売上管理シートと照合して <strong>${autoMatched.length}件</strong> を購入済みにしました
      <div class="archive-summary-sub">${autoMatched.map(m => escapeHtml(`${m.name.slice(0, 24)}（${m.bought.slice(5).replace("-", "/")}仕入れ）`)).join("、")}</div>
    </li>` : "";

  const groupHtml = g => {
    if (g.items.length === 1) return archiveItemHtml(g.items[0]);
    return `
      <li class="archive-group">
        <div class="archive-group-head">同じ商品 ${g.items.length}件 ・ 最安 ${formatYen(g.items[0].mercari_price)} ・ 最大差益 ${formatYen(g.best)}</div>
        <ul class="archive-list archive-group-list">${g.items.map(archiveItemHtml).join("")}</ul>
      </li>`;
  };

  const oldStart = byAdded ? -1 : list.findIndex(g => g.age != null && g.age >= 8);
  const body = list.map((g, i) =>
    (i === oldStart ? `<li class="archive-divider">8日以上前（売り切れている可能性が高い）</li>` : "") + groupHtml(g)
  ).join("");
  // 2026-11-23：購入済みは「表示：購入済み」の面に分けた（ここでは件数だけ案内する）
  const purchasedHtml = purchased.length
    ? `<li class="archive-divider">購入済みは上の「表示」で「購入済み」を選ぶと見られます</li>`
    : "";
  els.archiveList.innerHTML = notice + summary + body + purchasedHtml;
}

function renderRejected(items) {
  if (items.length === 0) {
    els.archiveEmpty.textContent = "却下された商品はありません。";
    els.archiveEmpty.style.display = "block";
    return;
  }
  els.archiveEmpty.style.display = "none";
  els.autoRejectedList.innerHTML = items.map(item => `
    <li class="archive-item" data-row="${item.row}">
      ${item.image_url ? `<img class="archive-thumb" src="${escapeAttr(item.image_url)}" alt="">` : `<div class="archive-thumb"></div>`}
      <div class="archive-info">
        <p class="name">${escapeHtml(item.name)}</p>
        <p class="meta">実利益率 ${formatPercent(item.real_margin)} ／ ROI ${formatPercent(item.roi)} ／ 却下理由：${escapeHtml(item.reason)}${item.is_auto ? "（自動）" : ""}</p>
      </div>
      <div class="archive-actions">
        <a class="${marketplaceInfo(item.mercari_url).cls}" href="${escapeAttr(item.mercari_url)}">${marketplaceInfo(item.mercari_url).label}で見る</a>
        <button data-action="restore">やっぱり仕入れ対象</button>
        ${item.is_auto ? `<button data-action="confirm" data-reason="${escapeAttr(item.reason)}">却下のままでOK</button>` : ""}
      </div>
    </li>
  `).join("");
}

els.archiveList.addEventListener("click", async e => {
  const btn = e.target.closest("button[data-action]");
  if (!btn) return;
  const li = btn.closest(".archive-item");
  const item = (state.archiveItems || new Map()).get(li.dataset.key);
  if (!item) return;
  const row = item.row;
  const action = btn.dataset.action;
  if (action === "purchased") {
    // 2026-11-22：支払額などを入れてもらい、購入済み＋売上管理シートへの記録をまとめて行う
    openPurchaseModal(item, "archive", "archive");
    return;
  }
  if (action === "nego-ng") {
    // 2026-12-05：交渉が通らなかったとき、この値段のままでの数字を出して買う／見送るの2択にする
    const info = li.querySelector(".archive-info");
    if (!info.querySelector(".keep-nego")) {
      info.insertAdjacentHTML("beforeend", negoPanelHtml(item, 'data-action="purchased"', 'data-action="nego-skip"'));
    }
    btn.disabled = true;
    return;
  }
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = "更新中…";
  try {
    // 2026-11-23：フリマ・発掘の候補はそれぞれのシートへ書く（archiveJudgeAction）
    if (action === "purchased-norecord") {
      // 売上管理シートに手入力済みの商品用：購入済みにするだけで、シートには書かない
      // （「購入済みにする」は必ず1行書き足すため、手入力の行と二重になる）
      if (!confirm("売上管理シートには書かずに、購入済みにだけします。よろしいですか？")) {
        btn.disabled = false;
        btn.textContent = original;
        return;
      }
      await gasPost("purchased", { row, kind: item.kind || "hits" });
    } else if (action === "not-purchased") {
      await gasPost(archiveJudgeAction(item), { row, url: item.mercari_url, judgment: "却下", reason: "未購入", noLog: true });
    } else if (action === "reject-archive") {
      await gasPost(archiveJudgeAction(item), { row, url: item.mercari_url, judgment: "却下", reason: "キャンセル", noLog: true });
    } else if (action === "nego-skip") {
      await gasPost(archiveJudgeAction(item), { row, url: item.mercari_url, judgment: "却下", reason: NEGO_FAIL_REASON, noLog: true });
    }
    refreshPendingPurchaseBadge();
    // 2026-09-02修正：判定ごとに一覧全体をloadArchive()で読み直していたため、
    // 件数が増えるほど1件処理するたびに待たされていた。書き込みは既に成功しているので、
    // 該当行だけDOMから消せば十分（サーバーへの再問い合わせ・全件再描画は不要）。
    const group = li.closest(".archive-group");
    li.remove();
    dropArchiveItem(archiveKey(item));
    if (group && !group.querySelector(".archive-item")) group.remove();
    if (!els.archiveList.querySelector(".archive-item")) {
      els.archiveEmpty.textContent = "アーカイブされた商品はまだありません。";
      els.archiveEmpty.style.display = "block";
    }
  } catch (e) {
    btn.disabled = false;
    btn.textContent = original;
    alert("更新に失敗しました。");
  }
});

els.autoRejectedList.addEventListener("click", async e => {
  const btn = e.target.closest("button[data-action]");
  if (!btn) return;
  const li = btn.closest(".archive-item");
  const row = Number(li.dataset.row);
  const action = btn.dataset.action;
  const reason = btn.dataset.reason || "";
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = "更新中…";
  try {
    if (action === "restore") {
      await gasPost("restoreRejected", { row });
      refreshPendingPurchaseBadge();
    } else if (action === "confirm") {
      await gasPost("confirmAutoRejected", { row, reason });
    }
    // 2026-09-02修正：archiveList側と同じ理由で、全件再読み込みではなく該当行の除去のみ
    li.remove();
    if (!els.autoRejectedList.children.length) {
      els.archiveEmpty.textContent = "却下された商品はありません。";
      els.archiveEmpty.style.display = "block";
    }
  } catch (e) {
    btn.disabled = false;
    btn.textContent = original;
    alert("更新に失敗しました。");
  }
});

els.archiveModeSelect.addEventListener("change", () => {
  document.getElementById("archive-sort-wrap").classList.toggle("hidden", els.archiveModeSelect.value !== "normal");
  loadArchive();
});

// 2026-11-23追加：仕入候補の並び（差益順／追加順）。選んだ並びはこの端末に覚えておく
try {
  const saved = localStorage.getItem("amacari_archive_sort");
  if (saved === "added" || saved === "profit") els.archiveSortSelect.value = saved;
} catch (e) {}
els.archiveSortSelect.addEventListener("change", () => {
  try { localStorage.setItem("amacari_archive_sort", els.archiveSortSelect.value); } catch (e) {}
  if (state.archiveLastItems) renderArchive(state.archiveLastItems, []);
});

// ---------- 全部タブ（2026-12-24） ----------
// ユーザーの目標：毎日の精査を1時間くらいで終わらせる。AR・RT・FRのタブを行き来するのが無駄なので、
// 3つのカードを1つの山にして評価の高い順に並べ、精査する価値の薄いカードは「裏」に回す（隠すだけ・判定はしない）。
// 元のAR・RT・FRタブはそのまま残し「元 ▾」で開ける。判定はカードの元のタブと同じ処理でシートに書く。
//
// 評価：S〜Cのランク（お金の働き・buyVerdict と同じ計算）＋「仕入れ実績あり」。⭐優先は使わない
//   （⭐の「お宝」「高利益率×手頃価格」は利益だけで決めていて、ランクとぶつかるため）。
// 並び：S → A → B → C → 品切れぎみ → 販売数を調べ中。同じ段の中は仕入れ実績ありが先、次にお金の働きが高い順。
// 裏に回すもの：D（2割引きでも届かない）・売れる目安45日超・Amazon本体がカート・カートなし（月3個未満）・
//   売れる目安なし・大型で利益3,000円未満か利益÷仕入れ値50%未満。
//   ただし前に仕入れたASINは、どれに当たっても表に出す。
// 根拠（12/1〜23の手動判定・review_log）：
//   ・精査は1日約230枚・1枚約30秒（中断込み）→1時間は約110〜120枚
//   ・残っている仕入れ77件：S〜C 69%・品切れぎみ 16%・D 5%・本体/カートなし/目安なし/調べ中 10%
//     （来るカードの割合は S〜C 約31%・品切れぎみ 約16%・D 約12%・本体/カートなし/目安なし 約38%）
//   ・同じランクの中で、前に仕入れたASINは仕入れ率 約50%（それ以外 約17〜20%）
//   ・大型（FBA手数料550円以上）87枚で仕入れ1件（ケルヒャー 8,500円で利益7,430円）。ユーザー：大型は1〜2個単位でしか
//     納品できないので、15,000円かけて3,000円のような商品は小物で探せる
const ALL_SRCS = ["amacari", "rt", "furima"];
const ALL_SRC_LABEL = { amacari: "AR", rt: "RT", furima: "FR" };
const ALL_TIERS = ["S", "A", "B", "C", "品切れぎみ", "調べ中"];
const ALL_LARGE_MIN_PROFIT = 3000; // 大型はこの利益（納品代行1,030円・カート価格込み）未満なら裏へ
const ALL_LARGE_MIN_ROI = 0.5;     // 大型は利益÷仕入れ値がこれ未満なら裏へ（12/1以降の仕入れの中央値は46%）
const ALL_LAST_REJECTED_KEY = { amacari: "lastRejected", rt: "rtLastRejected", furima: "furimaLastRejected" };
// 2026-12-28：「今日はここまででOK」。仕事で疲れた日は S〜B だけ見て終わりにできるように（本人の課題：時間とやる気）
const ALL_GOAL_TIERS = ["S", "A", "B"];
const ALL_SEC_PER_CARD = 30;       // 1枚の精査にかかる秒数の目安（12/1〜23の実績）
const allState = {
  failed: new Set(), // 読み込みに失敗した元のタブ（失敗中は「完了」と出さない）
  topKey: null,     // いま一番上にあるカード（読み込みが届いても入れ替えない）
  skip: [],         // 上スワイプ（あとで）したカードのキー（山の後ろへ）
  showBack: false,  // 裏のカードも見ているか
  lastSrc: null,    // 直前に判定したカードの元のタブ（ひとつ戻す用）
  done: 0,          // 全部タブで判定した枚数
  loading: 0,       // 読み込み中のタブの数
  judgedUrls: new Set(), // この画面で判定した出品（ARとRTに同じ出品があっても2回出さない）
};

function allKey(src, card) { return `${src}#${cardKey(card)}`; }
function isAllView() { return !!els.allView && !els.allView.classList.contains("hidden"); }

// 元のタブの山を描き直す（描き直すと全部タブも描き直る：refreshAllIfVisible）
function rerenderSource(src) {
  if (src === "furima") renderFurimaStack();
  else if (src === "desc") renderDescStack();
  else if (src === "rt") renderRtStack();
  else if (src === "rs") renderRsStack();
  else renderStack();
}
// 普段の山と後回し（隠している分）の両方から外す
function dropFromPool(src, card) {
  const k = LATE_SRC[src];
  if (!k) {
    const cardsKey = src === "desc" ? "descCards" : src === "rs" ? "rsCards" : "cards";
    state[cardsKey] = state[cardsKey].filter(c => c.row !== card.row);
    return;
  }
  state[k.cards] = state[k.cards].filter(c => c.row !== card.row);
  state[k.late] = (state[k.late] || []).filter(c => c.row !== card.row);
}

// 判定したとき（judge・様子見）に呼ぶ
function allNoteJudged(card, source, judgment) {
  if (!ALL_SRCS.includes(source)) return;
  const url = cardListingUrl(card);
  if (url) allState.judgedUrls.add(url);
  if (judgment === "却下" || judgment === "様子見") allState.lastSrc = source;
  if (isAllView()) allState.done++;
  refreshAllIfVisible();
}
// ひとつ戻したとき：カードを全部タブの一番上に戻す
function allNoteUndone(card, source) {
  if (!ALL_SRCS.includes(source)) return;
  const url = cardListingUrl(card);
  if (url) allState.judgedUrls.delete(url);
  allState.topKey = allKey(source, card);
  if (isAllView() && allState.done > 0) allState.done--;
}

// フリマのカードは損益分岐点・価格の項目名が違うので、AR/RTと同じ形に読み替える（buildFurimaCardEl と同じ）
function allRankCard(card, src) {
  if (src !== "furima") return card;
  return { ...card, pmax: Number(card.breakeven), mercari_price: Number(card.price), _noSet: true };
}

// 1枚のカードの評価。{ tier: 表に出す段（S〜C・品切れぎみ・調べ中）, back: 裏に回す理由, past, score }
function allEval(card, src) {
  const c = allRankCard(card, src);
  const q = c.qs;
  // 前に仕入れたASIN（様子見中は売れ行き待ちなので外す）
  const past = !card.watch_until && (card.past_judgment === "仕入れ対象" || card.past_judgment === "購入済み"
    || card.priority_reason === "仕入れ実績あり");
  let tier = "", back = "", score = 0;
  const top = recoveryTop(c), price = unitPrice(c);
  const profit = top != null && price > 0 ? top - price : null;
  if (!q) {
    tier = "調べ中";
  } else if (q.buybox === "なし") {
    if (Number(q.avg) >= CART_NONE_SELLING_MIN) { tier = "品切れぎみ"; score = profit || 0; }
    else back = "カートなし";
  } else if (planAmazonBlocks(q)) {
    back = "本体がカート";
  } else {
    const days = rankDays(q);
    const r = days == null ? null : recoveryCalc(c, days);
    if (days == null) back = "売れる目安なし";
    else if (!r) tier = "調べ中"; // 価格が足りず計算できない（自分で確認）
    else if (days > VERDICT_OK_DAYS) back = days > Number(q.days) ? `この種類が遅い（約${days}日）` : `売れるのが遅い（約${days}日）`;
    else if (r.rank === "D") back = "D";
    else { tier = r.rank; score = r.power; }
  }
  if (!back && q && q.large && profit != null && price > 0
      && (profit < ALL_LARGE_MIN_PROFIT || profit / price < ALL_LARGE_MIN_ROI)) {
    back = "大型・利益が薄い";
  }
  if (past && back) {
    // 前に仕入れたASINは裏に回さない（本物と分かっていて当たりやすい）。段はランクが無ければCの扱い
    tier = tier || "C";
    back = "";
  }
  return { tier, back, past, score };
}

function allCompare(a, b) {
  const ta = ALL_TIERS.indexOf(a.tier), tb = ALL_TIERS.indexOf(b.tier);
  if (ta !== tb) return (ta < 0 ? 99 : ta) - (tb < 0 ? 99 : tb);
  if (a.past !== b.past) return a.past ? -1 : 1;
  if (a.score !== b.score) return b.score - a.score;
  const da = String(a.card.date || ""), db = String(b.card.date || "");
  return da < db ? 1 : da > db ? -1 : 0;
}

// 全部タブの山（表に出すカード→裏を見ている時は裏のカード）を並べる
function allOrdered() {
  const entries = [];
  // 判定済みの出品と、いま理由・仕入れ状況を選んでいる出品（ARとRTの同じ出品が裏から出てこないように）
  const busy = new Set([state.pendingReject, state.pendingPurchase].filter(Boolean).map(cardListingUrl));
  ALL_SRCS.forEach(src => poolCards(src).forEach(card => {
    const url = cardListingUrl(card);
    if (url && (allState.judgedUrls.has(url) || busy.has(url))) return;
    entries.push({ src, card, key: allKey(src, card), ...allEval(card, src) });
  }));
  entries.sort(allCompare);
  // ARとRTに同じ出品があれば1枚だけ（評価の高い方）
  const seen = new Set();
  const uniq = entries.filter(e => {
    const url = cardListingUrl(e.card);
    if (!url) return true;
    if (seen.has(url)) return false;
    seen.add(url);
    return true;
  });
  const shown = uniq.filter(e => !e.back);
  const back = uniq.filter(e => e.back);
  let main = allState.showBack ? shown.concat(back) : shown;
  // 上スワイプ（あとで）したカードは後ろへ（した順）
  if (allState.skip.length) {
    const byKey = new Map(main.map(e => [e.key, e]));
    allState.skip = allState.skip.filter(k => byKey.has(k));
    const skipSet = new Set(allState.skip);
    main = main.filter(e => !skipSet.has(e.key)).concat(allState.skip.map(k => byKey.get(k)));
  }
  // いま一番上のカードは、読み込みが届いて順番が変わっても一番上のまま
  if (allState.topKey) {
    const i = main.findIndex(e => e.key === allState.topKey);
    if (i > 0) main.unshift(main.splice(i, 1)[0]);
  }
  return { main, shown, back };
}

function allBuildEl(e) {
  let el;
  if (e.src === "furima") {
    el = buildFurimaCardEl(e.card);
    if (e.past) {
      el.classList.add("card--priority");
      const first = Array.from(el.children).find(n => !n.classList.contains("swipe-flag"));
      if (first) first.insertAdjacentHTML("beforebegin", `<div class="priority-band"></div>`);
    }
  } else {
    // ⭐優先の帯は出さず、前に仕入れたASINだけ同じ帯で知らせる
    el = buildCardEl({ ...e.card, priority: e.past, priority_reason: e.past ? "仕入れ実績あり" : "" });
  }
  const band = el.querySelector(".priority-band");
  if (band && e.past) band.innerHTML = `🔁 仕入れ実績あり<span class="priority-band-reason">同じ商品を前に仕入れています</span>`;
  const name = el.querySelector(".card-name");
  if (name) {
    name.insertAdjacentHTML("afterbegin",
      `<span class="src-chip src-${e.src}">${ALL_SRC_LABEL[e.src]}</span>${e.plan ? `<span class="plan-chip">📋 今日のプラン</span>` : ""}${e.back ? `<span class="back-chip">裏：${escapeHtml(e.back)}</span>` : ""}`);
  }
  el.dataset.all = "1";
  el.dataset.src = e.src;
  el.dataset.key = e.key;
  return el;
}

// ---------- 売り場作業カード（2026-12-30） ----------
// 売れ残りの打ち手を「読むだけ」で終わらせないため、S〜B を見終わったあとに1日1件だけ「やること」を出す。
// 片付ける（やった／明日やる／見切る）までは「今日の分は完了」にせず、残りのカードも出さない。
// 何を出すかは Code.gs の shopTask（材料は stock_watch.py の「在庫チェック」）。
const SHOP_KIND = {
  ad: { icon: "📣", title: "広告を出す" },
  points: { icon: "🎁", title: "ポイントを付ける" },
  unpoints: { icon: "↩", title: "ポイントを元に戻す" },
};
const shopState = { data: null, day: "", loading: false, failed: false, busy: false, seen: "" };
const SHOP_AD_URL = "https://advertising.amazon.co.jp/campaign-manager";

function shopTaskNow() { return shopState.data && shopState.data.task && !shopState.data.doneToday ? shopState.data.task : null; }

async function loadShopTask() {
  const day = new Date().toDateString();
  if (shopState.loading || (shopState.data && shopState.day === day)) return;
  shopState.loading = true;
  shopState.failed = false;
  try {
    const d = await gasFetch("shopTask");
    // 裏（GAS）がまだ古い時は unknown action が返る。作業カードなしで今までどおり動かす
    if (!d || !d.ok) throw new Error((d && d.error) || "shopTask");
    shopState.data = d;
    shopState.day = day;
  } catch (err) {
    console.warn("売り場作業を読めませんでした", err);
    shopState.failed = true;
  } finally {
    shopState.loading = false;
    refreshAllIfVisible();
  }
}

function shopDateJa(offset) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function shopStepsHtml(t) {
  const d = t.detail || {};
  const yen = v => `¥${Number(v).toLocaleString()}`;
  if (t.kind === "ad") {
    return `<p class="shop-do">1日 <b>${yen(d.daily)}</b>・<b>${shopDateJa(d.days)}</b> まで（広告費は最大で約${yen(d.cost)}）</p>
      <ol><li>「広告を開く」→ キャンペーンを作成 → スポンサープロダクト広告</li>
      <li>商品は下のSKUで探す・オートターゲティング</li>
      <li>入札額 20円・動的な入札（ダウンのみ）</li>
      <li>1日の予算 ${d.daily}円・終了日 ${shopDateJa(d.days)}</li></ol>
      <p class="shop-remain">広告費を全部使っても、売れれば利益は約${yen(d.remain)}残ります</p>`;
  }
  if (t.kind === "points") {
    return `<p class="shop-do">ポイントを <b>${d.pct}%</b>（約${yen(d.cost)}分）にする</p>
      <ol><li>「在庫管理を開く」→ この商品のポイント欄を ${d.pct}% に</li><li>保存する（値段は変えない）</li></ol>
      <p class="shop-remain">売れれば利益は約${yen(d.remain)}残ります。${shopDateJa(d.days)} に結果を見ます</p>`;
  }
  return `<p class="shop-do">ポイントを <b>元の設定</b>（付けていなければ0）に戻す</p>
    <ol><li>「在庫管理を開く」→ この商品のポイント欄を直す</li><li>保存する</li></ol>
    <p class="shop-remain">付けたままだと、次に売れた時の利益が減ります</p>`;
}

function shopTaskHtml(t) {
  const k = SHOP_KIND[t.kind] || { icon: "🛒", title: t.kind };
  const facts = [
    t.age != null ? `仕入れから${t.age}日` : "",
    t.owner ? `カート：${escapeHtml(t.owner)}` : "",
    t.price != null ? `今の値段 ¥${t.price.toLocaleString()}` : "",
    t.nowProfit != null ? `利益 ¥${t.nowProfit.toLocaleString()}` : "",
  ].filter(Boolean).join("・");
  const inv = "https://sellercentral.amazon.co.jp/inventory?searchField=all&searchTerm=" + encodeURIComponent(t.sku);
  return `<div class="shop-card">
    <p class="shop-head">🛒 今日の売り場作業（1/1）<span>約3分</span></p>
    <div class="shop-item">
      <img src="https://images-na.ssl-images-amazon.com/images/P/${encodeURIComponent(t.asin)}.09.MZZZZZZZ.jpg" alt="" onerror="this.remove()">
      <div><p class="shop-name">${escapeHtml(t.name)}</p><p class="shop-facts">${facts}</p></div>
    </div>
    <p class="shop-title">${k.icon} ${k.title}</p>
    ${shopStepsHtml(t)}
    <div class="shop-links">
      ${t.kind === "ad" ? `<a href="${SHOP_AD_URL}" target="_blank" rel="noopener">広告を開く</a>` : ""}
      <a href="${inv}" target="_blank" rel="noopener">在庫管理を開く</a>
      <button class="copy-btn" data-copy="${escapeHtml(t.sku)}">SKUをコピー</button>
    </div>
    <div class="shop-acts">
      <button data-shop-act="done" class="shop-done">やった</button>
      ${t.canLater ? `<button data-shop-act="later">明日やる${t.kind === "unpoints" ? "" : `（あと${2 - t.later}回）`}</button>` : ""}
      ${t.canCut ? `<button data-shop-act="cut">やらない（見切る）</button>` : ""}
    </div>
    ${t.canLater ? "" : `<p class="shop-note">「明日やる」は2回使いました。やるか、見切るかを決めてください</p>`}
  </div>`;
}

// 実施中・結果（売れた／売れなかった）の一言
function shopStatusHtml() {
  const d = shopState.data;
  if (!d) return "";
  const news = d.news.map(n => n.status === "売れた"
    ? `<span class="shop-news ok">✅ ${escapeHtml(n.name.slice(0, 24))}：${escapeHtml(n.result)}${n.profit != null ? `（利益 約¥${n.profit.toLocaleString()}・${n.kindJa}代を引く前）` : ""}</span>`
    : `<span class="shop-news">⏹ ${escapeHtml(n.name.slice(0, 24))}：${escapeHtml(n.result)}</span>`).join("");
  const run = d.running.length ? `<span class="shop-news">🛒 実施中 ${d.running.length}件：${d.running.slice(0, 3).map(r =>
    `${escapeHtml(r.name.slice(0, 12))}…（${r.kindJa}・${r.until.slice(5).replace("-", "/")}まで）`).join("、")}</span>` : "";
  return news + run;
}

// S〜B を見終わって、読み込みも済んだ時だけ出す。返り値＝作業カードを出しているか
function renderShopTask(goalLeft) {
  const box = document.getElementById("shop-task");
  const t = shopTaskNow();
  const show = !!t && !goalLeft && !allState.loading && !allState.failed.size;
  const html = show ? shopTaskHtml(t) : "";
  if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
  box.classList.toggle("hidden", !show);
  if (show && shopState.seen !== t.sku + t.kind) {
    shopState.seen = t.sku + t.kind;
    gasPost("shopTaskAct", { sku: t.sku, kind: t.kind, act: "seen" }).catch(err => console.warn(err));
  }
  return show;
}

async function handleShopAct(btn) {
  const t = shopTaskNow();
  const act = btn.dataset.shopAct;
  if (!t || shopState.busy) return;
  if (act === "done" && !confirm(`「${(SHOP_KIND[t.kind] || {}).title}」の設定は終わりましたか？`)) return;
  if (act === "cut" && !confirm("この商品は手をかけず、自動の値下げに任せます。よろしいですか？")) return;
  shopState.busy = true;
  document.querySelectorAll("#shop-task .shop-acts button").forEach(b => { b.disabled = true; });
  try {
    const res = await gasPost("shopTaskAct", { sku: t.sku, kind: t.kind, act });
    const j = await res.json();
    if (j.error) throw new Error(j.error);
    shopState.data.doneToday = true;
    if (act === "done" && j.until) {
      shopState.data.running.push({ name: t.name, kind: t.kind, kindJa: t.kind === "ad" ? "広告" : "ポイント", until: j.until });
    }
    showToast(act === "later" ? "明日また出します"
      : act === "cut" ? `自動の値下げに任せます${t.age != null && t.age <= 60 ? "（仕入れから60日を過ぎると始まります）" : ""}`
      : j.until ? `記録しました。${j.until.slice(5).replace("-", "/")} まで見切りの値下げを止めます` : "記録しました");
  } catch (err) {
    showToast("保存できませんでした。もう一度押してください（" + err.message + "）", true);
  } finally {
    shopState.busy = false;
    document.querySelectorAll("#shop-task .shop-acts button").forEach(b => { b.disabled = false; });
    refreshAllIfVisible();
  }
}
document.getElementById("shop-task").addEventListener("click", e => {
  const btn = e.target.closest("[data-shop-act]");
  if (btn) { handleShopAct(btn); return; }
  handleCopyClick(e);
});

// S〜B の残りと時間の目安。見終わったら「今日の分は完了」（「あとで」にしたカードは残りに数えない）
function allGoalHtml(shown) {
  const skip = new Set(allState.skip);
  const goal = shown.filter(e => ALL_GOAL_TIERS.includes(e.tier));
  const left = goal.filter(e => !skip.has(e.key)).length;
  const later = goal.length - left;
  const laterNote = later ? `・あとで ${later}枚` : "";
  if (left) {
    const min = Math.max(1, Math.round(left * ALL_SEC_PER_CARD / 60));
    return `<span class="all-goal">🎯 今日はここまででOK：S〜B 残り <b>${left}</b>枚（約${min}分）${laterNote}${shopTaskNow() ? "→ 🛒 売り場作業 1件" : ""}</span>`;
  }
  if (allState.loading) return "";
  if (allState.failed.size) return `<span class="all-goal warn">⚠ 読み込めていないカードがあります（全部タブを押すと読み直します）</span>`;
  if (shopTaskNow()) return `<span class="all-goal">🎯 S〜B は見終わりました。あと1つ、売り場作業で今日の分は完了です${laterNote}</span>`;
  if (shopState.loading) return `<span class="all-goal">🛒 今日の売り場作業を確認中…</span>`;
  const rest = shown.length - goal.length;
  return `<span class="all-goal done">✅ ${allState.done || (shopState.data && shopState.data.doneToday) ? "今日の分は完了です。お疲れさまでした" : "いま S〜B のカードはありません"}${laterNote}`
    + `${rest ? `<small>残り ${rest}枚は余裕のある日だけでOK</small>` : ""}</span>${shopStatusHtml()}`;
}

function renderAllStack() {
  if (!els.allStack) return;
  els.allStack.querySelectorAll(".card").forEach(c => c.remove());
  const { main, shown, back } = allOrdered();
  // 2026-12-26：プランに選ばれるカードに印
  try { const pk = allPlanKeys(allState.judgedUrls); main.forEach(e => { e.plan = pk.has(e.key); }); } catch (err) { console.warn(err); }
  const shownLeft = main.filter(e => !e.back).length;
  els.allProgressLabel.textContent = `済 ${allState.done}・残 ${shownLeft}${allState.showBack ? `＋裏 ${main.length - shownLeft}` : ""}`;
  const counts = {};
  shown.forEach(e => { counts[e.tier] = (counts[e.tier] || 0) + 1; });
  const pastN = shown.filter(e => e.past).length;
  els.allSummary.innerHTML = allGoalHtml(shown) + ALL_TIERS.filter(t => counts[t])
    .map(t => `${t === "品切れぎみ" ? "品切れ" : t} <b>${counts[t]}</b>`).join("・")
    + (pastN ? `（うち仕入れ実績あり ${pastN}）` : "")
    + (main.some(e => e.plan) ? `・📋プラン <b>${main.filter(e => e.plan).length}</b>` : "")
    + (allState.loading ? " ⟳読み込み中" : "");
  els.allBackBtn.classList.toggle("hidden", back.length === 0);
  els.allBackBtn.textContent = allState.showBack ? `裏を隠す（裏 ${back.length}枚）` : `裏 ${back.length}枚を見る`;
  allUpdateUndoBtn();
  // 2026-12-28：「あとで」や下スワイプで順番が変わっている時だけ押せる
  document.getElementById("all-first-btn").disabled = !(allState.skip.length || (shown.length && main[0].key !== shown[0].key));
  // 2026-12-30：売り場作業を片付けるまで、残り（C・品切れぎみなど）のカードは出さない
  const skipKeys = new Set(allState.skip);
  const goalLeft = shown.some(e => ALL_GOAL_TIERS.includes(e.tier) && !skipKeys.has(e.key));
  const shopOn = renderShopTask(goalLeft);
  els.allStack.classList.toggle("shop-on", shopOn);
  if (shopOn) {
    els.allBackBtn.classList.add("hidden");
    els.allEmpty.style.display = "none";
    return;
  }
  if (!main.length) {
    allState.topKey = null;
    els.allEmpty.textContent = allState.loading ? "読み込み中…"
      : back.length ? `表のカードは全部見終わりました。お疲れさまでした（裏 ${back.length}枚は下のボタンで見られます）`
      : "判定待ちの商品はありません。お疲れさまでした。";
    els.allEmpty.style.display = "block";
    return;
  }
  els.allEmpty.style.display = "none";
  allState.topKey = main[0].key;
  const visible = main.slice(0, 3).reverse();
  visible.forEach((e, i) => {
    const el = allBuildEl(e);
    hydrateItemPhotos(el);
    const depthFromTop = visible.length - 1 - i;
    el.style.zIndex = String(100 - depthFromTop);
    el.style.transform = `scale(${1 - depthFromTop * 0.04}) translateY(${depthFromTop * 10}px)`;
    if (depthFromTop === 0) attachSwipe(el, e.card, e.src);
    els.allStack.appendChild(el);
  });
}

function allUpdateUndoBtn() {
  if (!els.allUndoBtn) return;
  const lastKey = ALL_LAST_REJECTED_KEY[allState.lastSrc];
  els.allUndoBtn.disabled = !(lastKey && state[lastKey]);
}

// 元のタブの山が変わるたびに呼ばれる。指でカードを動かしている最中は終わるまで待つ
let allRefreshTimer = null;
function refreshAllIfVisible() {
  if (!isAllView()) return;
  if (els.allStack.querySelector(".card.dragging, .card.flying")) {
    clearTimeout(allRefreshTimer);
    allRefreshTimer = setTimeout(refreshAllIfVisible, 300);
    return;
  }
  renderAllStack();
}

// 上スワイプ＝あとで（山の後ろへ）／下スワイプ＝あとでにしたカードを戻す（無ければ一番後ろのカードを上へ）
function finishAllVerticalSwipe(el, card, direction, src) {
  const key = allKey(src, card);
  el.classList.add("flying");
  el.style.transform = `translateY(${direction === "up" ? -window.innerHeight : window.innerHeight}px)`;
  el.style.opacity = "0";
  setTimeout(() => {
    el.remove();
    if (direction === "up") {
      allState.skip = allState.skip.filter(k => k !== key).concat(key);
      allState.topKey = null;
    } else if (allState.skip.length) {
      const k = allState.skip.pop();
      allState.topKey = k;
    } else {
      const { main } = allOrdered();
      if (main.length > 1) allState.topKey = main[main.length - 1].key;
    }
    renderAllStack();
  }, 220);
}

// 3つのタブのカードをまとめて読む（届いたものから山に混ぜる。一番上のカードは入れ替えない）
async function loadAll() {
  allState.skip = [];
  loadShopTask();
  allState.loading = 3;
  renderAllStack();
  const done = () => { allState.loading = Math.max(0, allState.loading - 1); refreshAllIfVisible(); };
  await Promise.all([loadCards(), loadRtCards(), loadFurimaCards()].map(p => p.catch(() => {}).finally(done)));
}

// 全部タブのカードのボタン（コピー・出品制限・型番通報・型番除外・価格の再調査・Keepa再読込・ASIN修正）
function allFindCard(node) {
  const cardEl = node.closest(".card");
  if (!cardEl) return null;
  const src = cardEl.dataset.src;
  const key = cardEl.dataset.key;
  const card = poolCards(src).find(c => allKey(src, c) === key);
  return card ? { src, card } : null;
}
els.allStack.addEventListener("click", handleCopyClick);
els.allStack.addEventListener("click", handleCheckRestrictionClick);
els.allStack.addEventListener("click", handleReportModelClick);
els.allStack.addEventListener("click", handleExcludeFurimaModelClick);
els.allStack.addEventListener("click", handleKeepaReload);
els.allStack.addEventListener("click", e => {
  const btn = e.target.closest(".recheck-price-btn, .link-asin-fix");
  if (!btn) return;
  e.stopPropagation();
  const found = allFindCard(btn);
  if (!found) return;
  const { src, card } = found;
  if (btn.classList.contains("link-asin-fix")) { openAsinFix(card, src); return; }
  const rerender = () => rerenderSource(src);
  if (src === "furima") recheckFurimaPrice(btn, () => card, rerender);
  else recheckHitsPrice(btn, () => card, rerender, "hits");
});

// ---------- タブ切り替え ----------

const VIEWS = {
  all:     { el: els.allView,     load: loadAll },
  review:  { el: els.reviewView,  load: loadCards },
  archive: { el: els.archiveView, load: loadArchive },
  rt:      { el: els.rtView,      load: loadRtCards },
  rs:      { el: els.rsView,      load: loadRsCards },
  desc:    { el: els.descView,    load: loadDescCards },
  furima:  { el: els.furimaView,  load: loadFurimaCards },
  log:     { el: document.getElementById("log-view"), load: loadLog },
  plan:    { el: document.getElementById("plan-view"), load: loadPlan },
};

els.tabs.forEach(tab => {
  tab.addEventListener("click", () => {
    els.tabs.forEach(t => t.classList.remove("active"));
    tab.classList.add("active");
    const view = tab.dataset.view;
    Object.entries(VIEWS).forEach(([key, v]) => {
      v.el.classList.toggle("hidden", key !== view);
    });
    VIEWS[view].load();
  });
});

// 2026-12-24：元のAR・RT・FRタブは普段隠し、「元 ▾」で出し入れする
const OLD_VIEWS = ["review", "rt", "furima"];
const tabsNav = document.querySelector(".tabs");
document.getElementById("tab-more").addEventListener("click", () => {
  const open = !tabsNav.classList.contains("show-old");
  tabsNav.classList.toggle("show-old", open);
  document.getElementById("tab-more").textContent = open ? "元 ▴" : "元 ▾";
});

els.sortSelect.addEventListener("change", () => {
  state.sort = els.sortSelect.value;
  loadCards();
});

els.furimaAccountSelect.addEventListener("change", () => {
  state.furimaAccount = els.furimaAccountSelect.value;
  loadFurimaCards();
});

els.undoBtn.addEventListener("click", () => undoLastReject("amacari"));
els.allUndoBtn.addEventListener("click", () => { if (allState.lastSrc) undoLastReject(allState.lastSrc); });
// 2026-12-28：評価の高い順（S→A→B…）の先頭に戻す。「あとで」にしたカードも元の順番に戻る
document.getElementById("all-first-btn").addEventListener("click", () => {
  allState.skip = [];
  allState.topKey = null;
  renderAllStack();
});
els.allBackBtn.addEventListener("click", () => {
  allState.showBack = !allState.showBack;
  renderAllStack();
});
document.getElementById("priority-jump-btn").addEventListener("click", () => jumpToPriority("amacari"));
document.getElementById("rt-priority-jump-btn").addEventListener("click", () => jumpToPriority("rt"));
els.furimaUndoBtn.addEventListener("click", () => undoLastReject("furima"));
els.descUndoBtn.addEventListener("click", () => undoLastReject("desc"));
els.rtUndoBtn.addEventListener("click", () => undoLastReject("rt"));
els.rsUndoBtn.addEventListener("click", () => undoLastReject("rs"));

document.getElementById("reason-cancel-btn").addEventListener("click", () => {
  const src = state.pendingRejectSource;
  const card = state.pendingReject;
  closeReasonModal();
  if (card) returnCardToTop(card, src);
  else rerenderSource(src);
});

// ---------- ユーティリティ ----------

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function escapeAttr(s) { return escapeHtml(s); }

// 2026-10-24追加：出品元URL(mercari_url)からマーケットプレイス名を判定する
// （フリマウォッチ/ラクマ追加時にリンクボタンが常に「メルカリ」固定表示だった抜けを修正）
function marketplaceInfo(url) {
  const u = url || "";
  if (u.includes("paypayfleamarket")) return { cls: "link-paypay", label: "PPフリマ" };
  if (u.includes("fril.jp"))          return { cls: "link-rakuma", label: "ラクマ" };
  return { cls: "link-mercari", label: "メルカリ" };
}

function formatYen(v) {
  const n = Number(v);
  return Number.isFinite(n) && v !== "" ? `¥${n.toLocaleString()}` : "−";
}

function formatPercent(v) {
  const n = Number(v);
  return Number.isFinite(n) && v !== "" ? `${n}%` : "−";
}

function formatRank(v) {
  const n = Number(v);
  return Number.isFinite(n) && v !== "" && v !== null ? `${n.toLocaleString()}位` : "−";
}

// card.dateは"yyyy-MM-dd HH:mm"形式（Code.gs側で'Asia/Tokyo'指定でフォーマット済み）。
// RTタブは検知から即座に判定するため、何時何分にヒットしたかが判断材料になる。
function formatHitTime(dateStr) {
  // 2026-12-06：秒付き（"2026-12-05 22:35:30"）も月/日 時:分に（カードを1画面に収めるため）
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}:\d{2})(?::\d{2})?/);
  if (!m) return dateStr || "−";
  return `${parseInt(m[2], 10)}/${parseInt(m[3], 10)} ${m[4]}`;
}

// ---------- ログ：目標ダッシュボード（2026-11-22作り直し） ----------
// 1日1万円から逆算して「今日なにをするか」を決める画面。集計は Code.gs getDashboard_。
//   1日の利益 ＝ 精査枚数 × 仕入れ率 × 1個あたりの利益
// 利益・仕入れ個数は売上管理シート（数日おきにまとめて記入）から数えるため、
// 1日あたりの値は「最後に記入した日まで」で割る（未記入の日で平均を下げない）。
// 精査枚数は review_log（スワイプごとの記録。11/15〜11/22は検知日ベースの推定）。

// 2026-12-01：目標のはしご（ユーザー合意）。売上管理シートの想定利益は実際に売れた額より高く出る
// （2025-12〜の仕入れ705個を注文と突き合わせたら、実際の利益は想定の約7割）。画面の利益は
// すべて「実売見込み＝想定利益×REAL_PROFIT_FACTOR」で数え、目標も実売で置く。
// いきなり1日1万円（実売）だと遠すぎてつらいので、今の実力（実売で月8〜10万）のすぐ上から段を上る。
// どこかの月で今の段に届いたら、次の段に上がる（この端末に記録・下がらない）。
// REAL_PROFIT_FACTOR は月1回くらい実際の売れ方で答え合わせして直す。
// 2026-12-05：0.7→0.6。SP-APIの入金明細（売れた542個）と突き合わせると、売れた分の実利益は想定の68%、
//   返金・納品送料等を差し引くと約60%（月額登録料は別）。差のほぼ全部は売るまでのカート価格の下落
// 2026-12-13：固定の0.6をやめ、毎晩 sell_actual.py が入金明細から出す「直近90日の 実際÷想定」を使う
//   （ダッシュボードの actual.factor）。読めないときは前回の値（この端末に保存）か0.6。
const ACTUAL_FACTOR_KEY = "amacari_real_factor";
let REAL_PROFIT_FACTOR = 0.6;
let REAL_REVENUE_FACTOR = 0.88; // 売上の掛け率（実際の売値÷出品価格）。下の「お金」の欄で使う
let REAL_FACTOR_SOURCE = "固定値";
try {
  const saved = JSON.parse(localStorage.getItem(ACTUAL_FACTOR_KEY) || "null");
  if (saved && saved.profit >= 0.3 && saved.profit <= 1) {
    REAL_PROFIT_FACTOR = saved.profit;
    if (saved.revenue >= 0.5 && saved.revenue <= 1.1) REAL_REVENUE_FACTOR = saved.revenue;
    REAL_FACTOR_SOURCE = `入金明細の直近90日（${saved.updated || ""}更新）`;
  }
} catch (e) {}
function applyActualFactors(actual) {
  if (!actual || !(actual.factor >= 0.3 && actual.factor <= 1)) return;
  REAL_PROFIT_FACTOR = Math.round(actual.factor * 100) / 100;
  if (actual.priceRatio >= 0.5 && actual.priceRatio <= 1.1) REAL_REVENUE_FACTOR = Math.round(actual.priceRatio * 100) / 100;
  REAL_FACTOR_SOURCE = `入金明細の直近90日（${(actual.updated || "").slice(5, 10).replace("-", "/")}更新）`;
  try {
    localStorage.setItem(ACTUAL_FACTOR_KEY, JSON.stringify({
      profit: REAL_PROFIT_FACTOR, revenue: REAL_REVENUE_FACTOR, updated: (actual.updated || "").slice(5, 10).replace("-", "/"),
    }));
  } catch (e) {}
}
const GOAL_STAGES = [150000, 200000, 250000, 300000]; // 月の利益（実売見込み）
const FINAL_DAILY_GOAL = 10000;
const GOAL_STAGE_KEY = "amacari_goal_stage";
let DAILY_PROFIT_GOAL = 5000; // 今の段の1日あたり。dashModel() が段から決める
let goalStageIndex = 0;

function realProfit(v) { return (Number(v) || 0) * REAL_PROFIT_FACTOR; }

// 売上管理シートの集計（想定利益）を実売見込みに直したコピーを返す
function dashRealSales(sales) {
  const days = (sales.days || []).map(x => ({
    ...x, profit: realProfit(x.profit),
    routes: Object.fromEntries(Object.entries(x.routes || {}).map(([r, v]) => [r, { ...v, profit: realProfit(v.profit) }])),
  }));
  const months = (sales.months || []).map(x => ({ ...x, profit: realProfit(x.profit) }));
  return { ...sales, days, months };
}

// 今の段を決める：終わった月（今月より前）のうち、段の金額に届いた月があれば次の段へ
function dashUpdateStage(months, monthKey) {
  let idx = 0;
  try { idx = Math.max(0, Number(localStorage.getItem(GOAL_STAGE_KEY)) || 0); } catch (e) {}
  const best = Math.max(0, ...months.filter(x => x.month < monthKey).map(x => x.profit));
  while (idx < GOAL_STAGES.length - 1 && best >= GOAL_STAGES[idx]) idx++;
  try { localStorage.setItem(GOAL_STAGE_KEY, String(idx)); } catch (e) {}
  goalStageIndex = idx;
  DAILY_PROFIT_GOAL = Math.round(GOAL_STAGES[idx] / 30 / 100) * 100;
  return { idx, monthly: GOAL_STAGES[idx], best };
}
function goalYenLabel(v) { return v % 10000 === 0 ? `${v / 10000}万円` : dashYen(v); }

const DASH_ROUTE_ORDER = ["AR", "RT", "RR", "RS", "MR", "FR", "Amacari外"];
const DASH_ROUTE_LABEL = {
  AR: "AR 自動リサーチ", RT: "RT リアルタイム", RR: "RR リピート", RS: "RS リピート検索",
  MR: "MR 説明文", FR: "FR フリマ監視", "Amacari外": "Amacari外",
};
// 見直しの予定。日付の7日前から「見直しの提案」に出す
const DASH_REVIEW_SCHEDULE = [
  // 12/6の[薄利]見直しは済み（31〜60日へ広げない・12/6合意）
  // 12/15に一度見た：当たり50件では巡回先ごとの差が偶然と区別できず、先に同じ検索の重複を除いた（RTスクリプト v3.39）
  { date: "2026-12-29", text: "収集元ごとの実績（rt_source_daily・review_log）で、当たり0なのに時間を食っている巡回先を外す（12/15は数字不足で見送り。家電カテゴリ＝精査120枚で当たり0に注目）" },
  // 12/18の仕入候補の期限は12/18・12/22に確認済み（候補から買えた率 35%→50%→59%。そのまま続ける）
  // 12/22の「売れる目安」の途中確認は済み（目安30日以内の中では目安の長短で差が見えない。数が少ないので基準は変えず1/20へ）
  { date: "2027-01-20", text: "お金の働き（12/17〜のバッジ・プラン）で買った分が、見込みどおりの日数と手残りになったか答え合わせ。「売れる目安」が7日・15日・30日以内で実際の日数に差が出るかも見る" },
];
// 却下理由が増えたときのヒント
const DASH_REASON_HINT = {
  "利益不足": "回転が良ければ薄利でも拾う方針です。利益より「売れる目安日数」で判断できているか確認を",
  "回転不良": "ランク帯ごとの必要利益率（profit_rules.py）を見直す候補です",
  "不一致": "型番の誤マッチが増えています。不一致再検証の結果を確認しましょう",
  "型番違い": "型番の誤マッチが増えています。不一致再検証の結果を確認しましょう",
  "部品・付属品だけ": "部品・付属品の出品が多いです。メルカリタイトルの除外語（替刃・ケース等）に足せる言葉がないか",
  "互換品・他社品": "互換品が多いです。「対応」「互換」「適合」のような除外語に足せる言葉がないか",
  "高値仕入": "pmax近くの出品が多いです。値下げ交渉で拾えるものがないか",
  "開封・状態不良": "収集の除外ワードに足せる言葉がないか確認を",
  "開封済み": "「開封」系の言葉が除外ワードで防げていないか確認を",
  "傷・使用感": "中古の混入が多いです。「使用」「傷」「中古」等の除外ワードを確認",
  "Amazon本体あり": "Amazon本体の有無を照合時に自動で弾けるか検討を",
  "カートなし": "カートなしの却下が多いです。月3個未満のものを自動で後ろに回すだけでなく、隠せるか検討を",
  "ライバル多い": "FBA出品者が多い商品が多いです。売れる目安日数の基準を見直す候補",
  "状態不明": "写真が少ない出品が多いです。画像インデックスで判断できるか確認を",
  "売切れ": "精査までの時間が長いと売り切れます。リアルタイム系を先に見ましょう",
};
const DASH_WEEKDAY = ["日", "月", "火", "水", "木", "金", "土"];
const DASH_COLOR = { bar: "#2a78d6", barSoft: "#86b6ef", ink2: "#52514e", muted: "#898781", grid: "#e1e0d9", band: "#f0efec" };

let dashData = null;

async function loadLog(fresh) {
  const body = document.getElementById("dash-body");
  const updated = document.getElementById("dash-updated");
  if (!dashData) body.innerHTML = '<p class="log-loading">読み込み中…（集計に20秒ほどかかることがあります）</p>';
  updated.textContent = "読み込み中…";
  try {
    const data = await gasFetch("dashboard", fresh === true ? { fresh: "1" } : undefined);
    if (data.error) throw new Error(data.error);
    dashData = data;
    applyActualFactors(data.actual);
    applyRankReview(data.rankReview);
    renderDashboard(data);
  } catch (e) {
    updated.textContent = "";
    if (!dashData) body.innerHTML = '<p class="log-loading">読み込みに失敗しました。</p>';
  }
}

document.getElementById("dash-refresh").addEventListener("click", () => loadLog(true));

// --- 日付・数値の小道具 ---
function dashAddDays(ymd, n) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function dashDiffDays(from, to) {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 864e5);
}
function dashMd(ymd) {
  const [, m, d] = ymd.split("-").map(Number);
  return `${m}/${d}`;
}
function dashMdw(ymd) {
  return `${dashMd(ymd)}（${DASH_WEEKDAY[new Date(ymd + "T00:00:00Z").getUTCDay()]}）`;
}
function dashYen(v) { return `¥${Math.round(v || 0).toLocaleString()}`; }
function dashCompact(v) {
  if (Math.abs(v) >= 10000) return `${+(v / 10000).toFixed(1)}万`;
  return Math.round(v).toLocaleString();
}
function dashPct(v, digits = 1) { return `${(v * 100).toFixed(digits)}%`; }
function dashHours(h) {
  if (h == null) return "記録なし";
  if (h < 1) return `${Math.round(h * 60)}分前`;
  if (h < 48) return `${+h.toFixed(1)}時間前`;
  return `${Math.round(h / 24)}日前`;
}
function dashNiceMax(v) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const k of [1, 2, 2.5, 5, 10]) if (k * p >= v) return k * p;
  return 10 * p;
}

// --- 集計（画面の数字はすべてここで作る） ---
function dashModel(d) {
  const today = d.today;
  // 2026-12-01：利益はすべて実売見込み（想定×REAL_PROFIT_FACTOR）で数える
  const sales = dashRealSales(d.sales || { days: [], months: [], lastEntryDate: "" });
  const stage = dashUpdateStage(sales.months, today.slice(0, 7));
  const reviews = d.reviews || { days: [], firstDate: "", reasons: { recent: {}, prior: {} }, sources: [] };
  const salesByDate = Object.fromEntries(sales.days.map(x => [x.date, x]));
  const revByDate = Object.fromEntries(reviews.days.map(x => [x.date, x]));
  const last = sales.lastEntryDate || "";

  const monthKey = today.slice(0, 7);
  const monthStart = `${monthKey}-01`;
  const thisMonth = sales.months.find(x => x.month === monthKey) || { count: 0, profit: 0 };
  const monthDays = last >= monthStart ? dashDiffDays(monthStart, last) + 1 : 0;
  const prevEnd = dashAddDays(monthStart, -1);
  const prevMonth = sales.months.find(x => x.month === prevEnd.slice(0, 7));
  const prevPerDay = prevMonth ? prevMonth.profit / Number(prevEnd.slice(8)) : null;

  const sumRange = (from, to) => {
    const r = { from, to, n: 0, rev: 0, cnt: 0, profit: 0 };
    for (let x = from; x <= to; x = dashAddDays(x, 1)) {
      r.n++;
      r.rev += (revByDate[x] || {}).total || 0;
      const s = salesByDate[x];
      if (s) { r.cnt += s.count; r.profit += s.profit; }
    }
    r.revPerDay = r.n ? r.rev / r.n : 0;
    r.rate = r.rev ? r.cnt / r.rev : 0;
    r.avg = r.cnt ? r.profit / r.cnt : 0;
    r.perDay = r.n ? r.profit / r.n : 0;
    return r;
  };

  // 逆算に使う期間：売上が記入済みで、精査の記録もある直近7日
  let win = null, prevWin = null;
  if (last && reviews.firstDate && last >= reviews.firstDate) {
    const from = [dashAddDays(last, -6), reviews.firstDate].sort().pop();
    win = sumRange(from, last);
    const pTo = dashAddDays(from, -1);
    const pFrom = dashAddDays(pTo, -(win.n - 1));
    if (pFrom >= reviews.firstDate) prevWin = sumRange(pFrom, pTo);
  }

  return {
    d, today, sales, reviews, salesByDate, revByDate, last, stage,
    monthKey, monthStart, thisMonth, monthDays,
    monthPerDay: monthDays ? thisMonth.profit / monthDays : 0,
    prevPerDay, win, prevWin,
    todayReviews: (revByDate[today] || {}).total || 0,
    unenteredDays: last ? dashDiffDays(last, today) : null,
  };
}

function renderDashboard(d) {
  const m = dashModel(d);
  document.getElementById("dash-updated").textContent =
    `集計 ${d.generatedAt}（10分ごとに更新・↻で今すぐ）` + ((d.errors || []).length ? ` ／ 一部読めませんでした：${d.errors.join("、")}` : "");
  document.getElementById("dash-body").innerHTML = [
    dashHeroHtml(m),
    dashMoneyMapHtml(m),
    dashStockHtml(m),
    dashMoneyHtml(m),
    dashActualHtml(m),
    dashRankReviewHtml(m),
    dashTodoHtml(m),
    dashLeverHtml(m),
    dashDailyHtml(m),
    dashPaceHtml(m),
    dashRouteHtml(m),
    dashProposalHtml(m),
    dashHealthHtml(m),
  ].join("");
  document.querySelectorAll("#dash-body .dash-chart").forEach(dashAttachTips);
}

// --- お金の地図（2026-12-24）：いまお金がどこに・いくら・いつ戻るか ---
// asin-tools/money_map.py が毎晩「お金の地図」シートに書く（入金待ち・在庫・未着）。手元の現金だけ本人が入れる。
// 目標（月30万）に要る回転資金の目安：今の1個の数字（仕入れ値 約2,600円・仕入れ→売れて入金まで約55日・
// 実利益 約1,100〜1,300円/個 ＝ 月約230〜270個）から 2,600×270×55÷30 ≒ 130万（12/24に本人へ出した数字）。
const MONEY_TARGET_CAPITAL = 1300000;
function dashMoneyMapHtml(m) {
  const mm = m.d.money;
  if (!mm || mm.pending == null) return "";
  // 2026-12-24：仕入れはカード払いなので手元の現金は数えない（本人）。現金の入力欄も出さない
  const parts = [
    { key: "pending", label: "Amazonの入金待ち", v: mm.pending, cls: "is-pending" },
    { key: "sell", label: "在庫（販売中）", v: mm.stockSellCost, cls: "is-sell" },
    { key: "inb", label: "在庫（納品中）", v: mm.stockInbCost, cls: "is-inb" },
    { key: "arr", label: "まだ届いていない仕入れ", v: mm.arrCost, cls: "is-arr" },
  ];
  const total = parts.reduce((s, p) => s + (p.v || 0), 0);
  const bar = total > 0 ? parts.filter(p => p.v > 0).map(p =>
    `<span class="money-seg ${p.cls}" style="width:${(p.v / total * 100).toFixed(1)}%" title="${p.label} ${dashYen(p.v)}"></span>`).join("") : "";
  const legend = parts.map(p => `
    <tr><th><span class="money-dot ${p.cls}"></span>${p.label}</th>
      <td><b>${dashYen(p.v)}</b></td>
      <td class="money-note">${
        p.key === "pending" ? (mm.nextDate ? `${dashMd(mm.nextDate)}に振込手続き` : "") :
        p.key === "sell" ? `仕入れ額。売れ残り（赤・橙）${dashYen(mm.stockSlowCost)}` :
        p.key === "inb" ? "仕入れ額" :
        `${mm.arrUnits}個・直近60日の仕入れ${mm.arrOldUnits ? `。<b class="dash-down">31日以上たって未着 ${mm.arrOldUnits}個 ${dashYen(mm.arrOldCost)}</b>` : ""}`
      }</td></tr>`).join("");
  const b = mm.back || {};
  const backRows = ["2週間以内", "1か月以内", "2か月以内", "2か月より先", "目安なし"]
    .filter(k => b[k] && b[k].cost > 0)
    .map(k => `<tr><th>${k}</th><td><b>${dashYen(b[k].amount)}</b></td><td class="money-note">仕入れ額 ${dashYen(b[k].cost)}</td></tr>`).join("");
  const recent = (mm.recent || []).slice(0, 4).map(r => `${dashMd(r.date)} ${dashYen(r.amount)}`).join("・");
  const gap = MONEY_TARGET_CAPITAL - total;
  return `
    <section class="dash-card">
      <h3 class="dash-title">お金の地図（いまお金がどこにあるか）</h3>
      <div class="dash-hero-row"><span class="dash-hero-value">${dashYen(total)}</span>
        <span class="dash-hero-goal">仕入れに回っているお金</span></div>
      <div class="money-bar">${bar}</div>
      <table class="rt-log-table money-table"><tbody>${legend}</tbody></table>
      ${backRows ? `<h4 class="stock-subtitle">在庫が売れて戻る見込み（売れる目安で分けた）</h4>
      <table class="rt-log-table money-table"><tbody>${backRows}</tbody></table>` : ""}
      <p class="dash-sub">目標の月30万円には、回転するお金が約${dashCompact(MONEY_TARGET_CAPITAL)}円いる計算（今の1個の数字で）。${
        gap > 0 ? `いまは約${dashCompact(total)}円なので、あと約${dashCompact(gap)}円分を回す必要があります。` : "いまの規模で届く計算です。"
      }直近30日のAmazonからの入金 ${dashYen(mm.paid30)}${recent ? `（${recent}）` : ""}。戻る見込みは今のカートで売った時の手取り（カートが無い分は仕入れ値）で、入金は売れてから最大14日後。${esc0(mm.updated)}更新。</p>
    </section>`;
}
// --- 答え合わせ（2026-12-26）：自分が買った商品の結果で、ROIと速さのどちらが効いているかを見る ---
// 本人：「判断材料がないと薄利は仕入れに行きにくく、ついROIの高いものに手を出して回収に時間がかかり、値下げで消耗している」
// asin-tools/rank_review.py が毎晩 売上管理スプレッドシートの「答え合わせ_1年」「答え合わせ_ランク」に書く（Code.gs readRankReview_）
const RANK_REVIEW_MIN_UNITS = 10;   // グループの個数がこれ未満なら「まだ少ない」と添える
function dashRankReviewHtml(m) {
  const rr = m.d.rankReview;
  if (!rr) return "";
  const pct = v => (v === "" || v == null) ? "—" : `${Math.round(Number(v) * 100)}%`;
  const cls = v => (v === "" || v == null) ? "" : Number(v) >= 0.5 ? "rr-good" : Number(v) >= 0.3 ? "rr-ok" : "rr-bad";
  let year = "";
  if (rr.year && rr.year.rows.length) {
    const rows = rr.year.rows;
    const rbs = [...new Set(rows.map(r => r["想定ROI"]))];
    const dbs = [...new Set(rows.map(r => r["売れるまで"]))];
    const at = (rb, db) => rows.find(r => r["想定ROI"] === rb && r["売れるまで"] === db) || {};
    // 「薄利で速い」と「厚利で遅い」を表の数字で比べる（毎晩変わるので文章も数字から作る）
    const thinFast = at(rbs[0], dbs[0]), richSlow = at(rbs[rbs.length - 1], dbs[dbs.length - 1]);
    const tf = Number(thinFast["お金の増え方（1か月あたり）"]), rs = Number(richSlow["お金の増え方（1か月あたり）"]);
    const compare = Number.isFinite(tf) && Number.isFinite(rs) && thinFast["個数"] && richSlow["個数"]
      ? `想定ROI${rbs[0]}で${dbs[0]}に売れた分は月${pct(tf)}、想定ROI${rbs[rbs.length - 1]}で${dbs[dbs.length - 1]}かかった分は月${pct(rs)}${tf > rs ? "＝薄利でも速い方が増えています" : ""}。` : "";
    year = `
      <h4 class="stock-subtitle">これまでに売れた分：1か月あたりお金が何%増えたか</h4>
      <table class="rt-log-table rr-table"><thead><tr><th>想定ROI＼売れるまで</th>${dbs.map(d => `<th>${esc0(d)}</th>`).join("")}</tr></thead>
      <tbody>${rbs.map(rb => `<tr><th>${esc0(rb)}</th>${dbs.map(db => {
        const c = at(rb, db), n = Number(c["個数"]) || 0;
        const v = c["お金の増え方（1か月あたり）"];
        return `<td class="${n ? cls(v) : ""}"><b>${n ? pct(v) : "—"}</b><small>${n ? `${n}個・1個${dashYen(c["1個の実際の利益"])}` : ""}</small></td>`;
      }).join("")}</tr>`).join("")}</tbody></table>
      <p class="dash-sub">月30万円には、回すお金が<b>1か月で約30%増える</b>必要があります（回転資金100万円の場合）。緑＝50%以上・黄＝30〜50%・赤＝30%未満。
      どの行も、右へ行く（売れるのが遅い）ほど下がります。${compare}${esc0(rr.year.meta["対象"] || "")}</p>`;
  }
  let groups = "";
  if (rr.groups && rr.groups.rows.length) {
    const body = rr.groups.rows.map(g => {
      const n = Number(g["買った個数"]) || 0;
      if (!n) return "";
      const few = n < RANK_REVIEW_MIN_UNITS ? `<small class="dash-down">（まだ少ない）</small>` : "";
      return `<tr><th>${esc0(g["グループ"])}${few}</th>
        <td>${n}個<small>売れた ${g["売れた個数"]}個・残り ${g["まだ売れていない個数"]}個${Number(g["うち30日以上たった個数"]) ? `（30日以上 ${g["うち30日以上たった個数"]}）` : ""}</small></td>
        <td>${g["売れるまでの日数（中央値）"] === "" ? "—" : `${g["売れるまでの日数（中央値）"]}日`}<small>1個 ${g["1個の実際の利益（売れた分の平均）"] === "" ? "—" : dashYen(g["1個の実際の利益（売れた分の平均）"])}${Number(g["赤字の個数"]) ? `・赤字${g["赤字の個数"]}` : ""}</small></td>
        <td class="${cls(g["お金の増え方（1か月あたり）"])}"><b>${pct(g["お金の増え方（1か月あたり）"])}</b></td></tr>`;
    }).join("");
    groups = `
      <h4 class="stock-subtitle">11/22以降に買った分：仕入れた日のランク別</h4>
      <table class="rt-log-table rr-table rr-groups"><thead><tr><th>グループ</th><th>買った</th><th>売れるまで・1個の利益</th><th>1か月あたり</th></tr></thead>
      <tbody>${body}</tbody></table>
      <p class="dash-sub">ランクは仕入れた日のデータで付け直したもの。まだ売れていない分も、今日までの日数ぶんお金を寝かせたとして数えています（だから売れ残りが多いほど下がる）。件数が少ないうちは、1件の大きな赤字で大きく動きます。${esc0(rr.groups.meta["更新日時"] || "")}更新。</p>`;
  }
  if (!year && !groups) return "";
  return `
    <section class="dash-card">
      <h3 class="dash-title">答え合わせ（ROIと速さ、どちらが効いているか）</h3>
      ${year}${groups}
    </section>`;
}

function esc0(v) {
  return String(v == null ? "" : v).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

// --- ① 目標（ヒーロー） ---
function dashHeroHtml(m) {
  const pct = m.monthPerDay / DAILY_PROFIT_GOAL;
  const delta = m.prevPerDay != null ? m.monthPerDay - m.prevPerDay : null;
  const range = m.monthDays
    ? `${dashMd(m.monthStart)}〜${dashMd(m.last)}（記入済み${m.monthDays}日）で ${dashYen(m.thisMonth.profit)}・${m.thisMonth.count}個`
    : "今月の記入はまだありません";
  // 2026-12-01：目標のはしご。今の段を太く、上った段に✓、最終目標（1日1万円）は端に小さく
  const [yy, mm] = m.monthKey.split("-").map(Number);
  const dim = new Date(yy, mm, 0).getDate();
  const forecast = m.monthPerDay * dim; // このペースで月末まで続けたら
  const ladder = GOAL_STAGES.map((v, i) => {
    const cls = i < m.stage.idx ? "is-passed" : i === m.stage.idx ? "is-current" : "";
    return `<span class="dash-stage ${cls}">${i < m.stage.idx ? "✓ " : ""}${goalYenLabel(v)}</span>`;
  }).join('<span class="dash-stage-arrow">›</span>');
  return `
    <section class="dash-card dash-hero">
      <div class="dash-label">今の段：月 ${goalYenLabel(m.stage.monthly)}（1日 ${dashYen(DAILY_PROFIT_GOAL)}）</div>
      <div class="dash-stages">${ladder}</div>
      <div class="dash-hero-row">
        <span class="dash-hero-value">${dashYen(m.monthPerDay)}</span>
        <span class="dash-hero-goal">／日　目標 ${dashYen(DAILY_PROFIT_GOAL)}</span>
      </div>
      <div class="dash-meter" role="img" aria-label="目標の${Math.round(pct * 100)}%">
        <div class="dash-meter-fill${pct >= 1 ? " is-done" : ""}" style="width:${Math.min(100, pct * 100).toFixed(1)}%"></div>
      </div>
      <div class="dash-hero-meta">
        <span>目標の <strong>${Math.round(pct * 100)}%</strong></span>
        ${m.monthDays ? `<span>このペースで月末 約${dashCompact(forecast)}円${forecast >= m.stage.monthly ? "（段クリア）" : ""}</span>` : ""}
        ${delta != null ? `<span class="${delta >= 0 ? "dash-up" : "dash-down"}">${delta >= 0 ? "▲" : "▼"} 先月比 ${delta >= 0 ? "+" : "−"}${dashYen(Math.abs(delta))}/日</span>` : ""}
      </div>
      <p class="dash-sub">${range}。利益はすべて実売見込み（売上管理シートの想定利益×${REAL_PROFIT_FACTOR}。この掛け率は${REAL_FACTOR_SOURCE}の「実際の利益÷想定の利益」で、返金・納品送料込み）。どこかの月で今の段に届いたら次の段に上がります。最終目標は1日 ${dashYen(FINAL_DAILY_GOAL)}。</p>
    </section>`;
}

// --- お金（2026-12-01）：仕入金額・売上・利益・ROI を今月と先月で ---
// 仕入金額は実際に払った額なので1つ。売上・利益・ROIは「想定」（売上管理シート）と
// 「実売見込み」を並べる。2025-12〜の仕入れ583個を注文と突き合わせた結果、実際の売値は
// 想定の88%（金額の重みつき）、利益は想定の70%だった。
// 2026-12-13：REAL_REVENUE_FACTOR は上（REAL_PROFIT_FACTOR の隣）で宣言し、入金明細の実績で上書きする
function dashMoneyHtml(m) {
  const raw = (m.d.sales && m.d.sales.months) || [];
  if (!raw.length || raw.every(x => x.revenue == null)) return ""; // GASが古い版のとき
  const cur = raw.find(x => x.month === m.monthKey);
  const prevKey = dashAddDays(m.monthStart, -1).slice(0, 7);
  const prev = raw.find(x => x.month === prevKey);
  const cols = [
    { label: `今月${m.monthDays ? `（〜${dashMd(m.last)}）` : ""}`, x: cur },
    { label: `先月（${Number(prevKey.slice(5))}月）`, x: prev },
  ].filter(c => c.x && c.x.count);
  if (!cols.length) return "";
  const pair = (est, real, fmt) => `<div class="dash-money-est">想定 ${fmt(est)}</div><div class="dash-money-real">見込み <b>${fmt(real)}</b></div>`;
  const pct = v => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : "−");
  const rows = [
    { name: "仕入金額", cells: cols.map(c => `<b>${dashYen(c.x.cost)}</b><div class="dash-money-est">${c.x.count}個</div>`) },
    { name: "売上", cells: cols.map(c => pair(c.x.revenue, c.x.revenue * REAL_REVENUE_FACTOR, dashYen)) },
    { name: "利益", cells: cols.map(c => pair(c.x.profit, realProfit(c.x.profit), dashYen)) },
    { name: "ROI", cells: cols.map(c => pair(c.x.profit / c.x.cost, realProfit(c.x.profit) / c.x.cost, pct)) },
  ];
  return `
    <section class="dash-card">
      <h3 class="dash-title">お金（仕入れた月で集計）</h3>
      <table class="rt-log-table dash-money">
        <thead><tr><th></th>${cols.map(c => `<th>${c.label}</th>`).join("")}</tr></thead>
        <tbody>${rows.map(r => `<tr><th>${r.name}</th>${r.cells.map(v => `<td>${v}</td>`).join("")}</tr>`).join("")}</tbody>
      </table>
      <p class="dash-sub">想定＝売上管理シート（仕入れた時のカート価格）。見込み＝実際の売れ方で直した額（売上は想定×${REAL_REVENUE_FACTOR}・利益は×${REAL_PROFIT_FACTOR}。${REAL_FACTOR_SOURCE}）。ROI＝利益÷仕入金額。売れるまで平均3〜4週間かかるので、今月仕入れた分の多くはまだ売れていません。</p>
    </section>`;
}

// --- 在庫の見張り（2026-12-13）：売れ残りの警告と対策 ---
// asin-tools/stock_watch.py が毎晩、FBA在庫・今のカート・売上管理シートから1SKUずつ判定する（売上管理シート「在庫チェック」）。
// 赤＝今すぐ決める（損切り・長期保管料）／橙＝手を打つ（分岐割れ・本体がカート等）／黄＝気にかける／緑＝順調・納品中
const STOCK_LEVEL = {
  "赤": { cls: "is-red", label: "今すぐ決める" },
  "橙": { cls: "is-orange", label: "手を打つ" },
  "黄": { cls: "is-yellow", label: "気にかける" },
  "緑": { cls: "is-green", label: "順調" },
};
function dashStockHtml(m) {
  const s = m.d.stock;
  if (!s || !s.items || !s.items.length) return "";
  const cnt = { "赤": 0, "橙": 0, "黄": 0, "緑": 0 };
  let units = 0, cost = 0;
  s.items.forEach(x => { cnt[x.level] = (cnt[x.level] || 0) + 1; units += x.qty || 0; cost += (x.cost || 0) * (x.qty || 0); });
  const esc = v => String(v == null ? "" : v).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const yen = v => (v == null ? "−" : dashYen(v));
  const itemHtml = x => {
    const lv = STOCK_LEVEL[x.level] || STOCK_LEVEL["緑"];
    const facts = [
      x.age != null ? `仕入れから${x.age}日` : "",
      x.price ? `出品 ${yen(x.price)}` : "",
      x.cart ? `カート ${yen(x.cart)}${x.owner ? `（${esc(x.owner)}）` : ""}` : "",
      x.breakeven ? `分岐 ${yen(x.breakeven)}` : "",
      x.nowProfit != null ? `今売ると <b class="${x.nowProfit < 0 ? "dash-down" : ""}">${yen(x.nowProfit)}</b>` : "",
      x.qty > 1 ? `${x.qty}個` : "",
    ].filter(Boolean).join("・");
    return `
      <li class="stock-item ${lv.cls}">
        <div class="stock-head"><span class="stock-badge">${esc(x.status)}</span>
          <a href="https://www.amazon.co.jp/dp/${esc(x.asin)}" target="_blank" rel="noopener">${esc(x.name)}</a></div>
        <div class="stock-facts">${facts}</div>
        ${x.advice ? `<div class="stock-advice">${esc(x.advice)}</div>` : ""}
      </li>`;
  };
  // 2026-12-13：価格の見直し（価格改定ツールの微調整用。ツールは作らず、どの商品をいくらに直すかだけ出す）
  const recs = s.items.filter(x => x.recPrice);
  const recHtml = recs.length ? `
      <h4 class="stock-subtitle">価格の見直し ${recs.length}件（価格改定ツールの微調整に）</h4>
      <ul class="stock-list">${recs.map(x => `
        <li class="stock-item is-price">
          <div class="stock-head"><a href="https://www.amazon.co.jp/dp/${esc(x.asin)}" target="_blank" rel="noopener">${esc(x.name)}</a></div>
          <div class="stock-price">${yen(x.price)} → <b>${yen(x.recPrice)}</b>${x.recDiff != null ? `<span class="${x.recDiff < 0 ? "dash-down" : "dash-up"}">（1個 ${x.recDiff >= 0 ? "+" : "−"}${dashYen(Math.abs(x.recDiff))}）</span>` : ""}</div>
          <div class="stock-facts">${esc(x.recReason)}・SKU ${esc(x.sku)}</div>
        </li>`).join("")}</ul>` : "";
  const warn = s.items.filter(x => x.level !== "緑");
  const ok = s.items.filter(x => x.level === "緑");
  const summary = Object.keys(STOCK_LEVEL).map(k =>
    `<span class="stock-count ${STOCK_LEVEL[k].cls}">${STOCK_LEVEL[k].label} ${cnt[k] || 0}</span>`).join("");
  return `
    <section class="dash-card">
      <h3 class="dash-title">在庫の見張り（売れ残りの警告と対策）</h3>
      <div class="stock-summary">${summary}</div>
      <p class="dash-sub">FBAの在庫 ${s.items.length}SKU・${units}個（仕入れ額 約${dashYen(cost)}）。${esc(s.updated)}時点。損益分岐＝この値段より安く売ると赤字になる線（手数料・外注費込み）。</p>
      ${recHtml}
      ${recs.length ? `<h4 class="stock-subtitle">売れ残りの警告</h4>` : ""}
      ${warn.length ? `<ul class="stock-list">${warn.map(itemHtml).join("")}</ul>` : `<p class="dash-sub">気になる在庫はありません。</p>`}
      ${ok.length ? `<details class="stock-ok"><summary>順調・納品中 ${ok.length}SKU を見る</summary><ul class="stock-list">${ok.map(itemHtml).join("")}</ul></details>` : ""}
    </section>`;
}

// --- 売れた分の実績（2026-12-13）：Amazonの入金明細で、売れた月ごとの本当の利益 ---
// asin-tools/sell_actual.py が毎晩、入金明細と売上管理シートをSKUで結びつけて書く（売上管理スプレッドシートの「実利益_明細」）
function dashActualHtml(m) {
  const a = m.d.actual;
  if (!a || !a.months || !a.months.length) return "";
  const cols = a.months.slice(0, 2);
  const pct = v => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : "−");
  const rows = [
    { name: "売れた個数", cells: cols.map(c => `<b>${c.shipped}個</b>${c.lossUnits ? `<div class="dash-money-est">うち赤字 ${c.lossUnits}個</div>` : ""}`) },
    { name: "実際の利益", cells: cols.map(c => `<b>${dashYen(c.actual)}</b><div class="dash-money-est">想定 ${dashYen(c.expected)}（${pct(c.expected ? c.actual / c.expected : NaN)}）</div>`) },
    { name: "売上", cells: cols.map(c => `<b>${dashYen(c.revenue)}</b>`) },
    { name: "売れるまで", cells: cols.map(c => (c.avgDays ? `平均 ${Math.round(c.avgDays)}日` : "−")) },
  ];
  const label = c => (c.month === m.monthKey ? `今月（${Number(c.month.slice(5))}月）` : `${Number(c.month.slice(5))}月`);
  return `
    <section class="dash-card">
      <h3 class="dash-title">売れた分の実績（売れた月で集計）</h3>
      <table class="rt-log-table dash-money">
        <thead><tr><th></th>${cols.map(c => `<th>${label(c)}</th>`).join("")}</tr></thead>
        <tbody>${rows.map(r => `<tr><th>${r.name}</th>${r.cells.map(v => `<td>${v}</td>`).join("")}</tr>`).join("")}</tbody>
      </table>
      <p class="dash-sub">Amazonの入金明細から。実際の利益＝実際の売値−Amazon手数料（実額）−仕入れ値−外注費で、返金・納品送料も差し引き済み（月額登録料は別）。直近90日は ${a.units}個で 実際÷想定 ${pct(a.factor)}・赤字 ${a.lossUnits}個・平均 ${a.avgDays ? Math.round(a.avgDays) : "−"}日で売れています。1個ずつの明細は売上管理シートの「実利益_明細」（${a.updated}更新）。</p>
    </section>`;
}

// --- 今日の仕入れプラン（2026-11-24） ---
// 「今日あと何円」を、いま精査待ちのカード（AR＋読み込み済みならRT）から組み立てる。
// 資金の上限は決めず、お金を寝かせない基準で選ぶ（ユーザー方針：効率の悪い資金運用はいや）。
//   月利回り ＝ 差益 ÷ 仕入れ値 × 30 ÷ 売れる目安日数（1万円を1か月置いて何円増えるか）
//   ・売れる目安が PLAN_MAX_DAYS 日を超えるものと、月利回りが PLAN_MIN_MONTHLY 未満のものは入れない
//   ・売れる目安が分からない（QS表示なし・取得中）ものは優先カードだけ入れ、同じ枠の最後に回す
//   ・選ぶ順：⭐優先（仕入れ率7.7%）→ 🔄高回転・薄利 → 通常。同じ枠の中は月利回りの高い順
//   ・同じASINは1枚だけ（重ねて買うと自分同士でカートを取り合い、回転が落ちるため）
// 精査で落ちるカードも多いので、目標に届いた後の数枚を「予備」として出す。
// 2026-12-04：60→45日。11/20以降の仕入れ53件は全部45日以内で、60日の上限は一度も効いていなかった
// （手動「回転不良」却下の目安は中央値30日）。
const PLAN_MAX_DAYS = 45;
const PLAN_MIN_MONTHLY = 0.10;
const PLAN_MIN_PROFIT = 500;
// 2026-12-14：納品代行の外注費＋外注送料（売上管理シート「標準」60＋11円）。プランの差益から引く
const PLAN_OUTSOURCE_FEE = 71;
const PLAN_OUTSOURCE_FEE_LARGE = 1030; // 大型（外注費330＋外注送料700）。販売数係のFBA手数料で判定（card.qs.large）
// 2026-11-26：🔄高回転・薄利はプランでは売れる目安15日以内だけ（ユーザーの見立て：仕入れ→Amazon在庫まで約10日＋
// 入金2週間ごと。15日で売れれば約1か月で資金が戻る）。16〜30日はARに緑で出るが、プランには入れない。
const PLAN_THIN_MAX_DAYS = 15;
const PLAN_MAX_PICKS = 12;
const PLAN_SPARE = 5;
// 2026-12-03：利益と回転のバランスで選ぶ（planScore）。数字は仮。1〜2週間後に実際に売れた日数と利益で見直す。
const PLAN_NEGO_DISCOUNT = 0.6;   // 値引きが要るカードの点数の下げ幅
const PLAN_AVG_DAYS_MAX = 20;     // プラン全体の平均の売れる目安の上限（在庫を抱え込まない）
const PLAN_PRIORITY_BOOST = 1.3;  // 優先カードの点数の上げ幅（過去の仕入れ率が高い分）
const PLAN_UNKNOWN_DAYS = 30;     // 売れる目安が分からないカードはこの日数として扱う
const PLAN_MIN_PICKS = 5;         // 目標に届いても最低この枚数は出す（精査で多くが却下されるため）

// 2026-11-24追加：プランの進み具合をこの端末に記録する（日付が変わるとリセット）。
//   shown：今日プランに出したカード／judged：その判定／bought：今日この端末で仕入確定した想定利益
// 却下したカードは山から消えるので、プランを開き直すと自動で次の候補が入る（差し替え）。
// 仕入確定の利益はダッシュボード集計（10分キャッシュ）より後の分だけ足して、すぐ「あと○円」に効かせる。
const PLAN_LOG_KEY = "amacari_plan_log";
function nowYmdHm() {
  const d = new Date();
  return `${todayYmd()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function readPlanLog() {
  let log = null;
  try { log = JSON.parse(localStorage.getItem(PLAN_LOG_KEY) || "null"); } catch (e) {}
  if (!log || log.date !== todayYmd()) log = { date: todayYmd(), shown: {}, judged: {}, bought: [] };
  return log;
}
function writePlanLog(log) {
  try { localStorage.setItem(PLAN_LOG_KEY, JSON.stringify(log)); } catch (e) {}
}
function planNoteJudgment(card, judgment) {
  const log = readPlanLog();
  const key = cardKey(card);
  // 2026-11-26：精査の「見込み」（③）はプラン外のカードも含めて、判定したカード全部を数える
  if (!log.ev) log.ev = {};
  log.ev[key] = planCardEv(card);
  if (log.shown[key]) log.judged[key] = judgment;
  writePlanLog(log);
  planReviewAfterJudge(card, judgment);
}

// 2026-12-03：プランのモード（startPlanReview で開始）。state.planReview = { keys, tiers, judged }
function planReviewPos(card) {
  const pr = state.planReview;
  return pr ? pr.keys.indexOf(cardKey(card)) : -1;
}
function planBandHtml(card, pos) {
  const pr = state.planReview;
  const tier = pr.tiers[cardKey(card)];
  const tierLabel = tier === 0 ? "⭐ 優先" : tier === 1 ? "🔄 高回転・薄利" : "通常";
  return `<div class="plan-band">📋 今日のプラン ${pos + 1}/${pr.keys.length}<span class="priority-band-reason">${tierLabel}${card.priority_reason ? `・${escapeHtml(card.priority_reason)}` : ""}</span></div>`;
}
function planReviewInPool(key) {
  return (state.cards || []).some(c => cardKey(c) === key) || (state.rtCards || []).some(c => cardKey(c) === key);
}
function planReviewAfterJudge(card, judgment) {
  const pr = state.planReview;
  if (!pr) return;
  const key = cardKey(card);
  if (pr.keys.indexOf(key) < 0) return;
  pr.judged[key] = judgment;
  const left = pr.keys.filter(k => k !== key && !pr.judged[k] && planReviewInPool(k));
  if (left.length) return;
  endPlanReview(true);
}
function endPlanReview(completed) {
  const pr = state.planReview;
  state.planReview = null;
  document.body.classList.remove("plan-mode");
  if (!completed || !pr) return;
  const vals = Object.values(pr.judged);
  const buy = vals.filter(j => j === "購入済み").length;
  const cand = vals.filter(j => j === "仕入れ対象").length;
  const rej = vals.filter(j => j === "却下").length;
  showToast(`📋 プラン完了！ 仕入 ${buy}・仕入候補 ${cand}・却下 ${rej}。ここからは普段の精査です`);
  // 残りのカードを青から普段の見た目に戻す（スワイプのアニメーションが終わってから）
  setTimeout(() => {
    renderStack();
    if ((state.rtCards || []).length) renderRtStack();
  }, 450);
}

// 2026-11-26 ③：1枚精査するごとの見込み利益＝そのカードの差益×過去の仕入れ率。
//   却下でも「当たりを引くための作業」が積み上がっていることを見せる（本物の利益とは混ぜない）。
//   仕入れ率は 10/1〜11/20 の実績（優先7.7%・通常0.6%）。🔄高回転・薄利はまだ実績が少ないので通常と同じ扱い。
const PLAN_EV_RATE_PRIORITY = 0.077;
const PLAN_EV_RATE_NORMAL = 0.006;
function planCardEv(card) {
  const profit = Number(card.pmax) * setQty(card) - Number(card.mercari_price);
  if (!Number.isFinite(profit) || profit <= 0) return 0;
  return profit * (card.priority ? PLAN_EV_RATE_PRIORITY : PLAN_EV_RATE_NORMAL);
}

// 今日の仕入れ（想定利益）：売上管理シートの集計＋集計より後にこの端末で仕入確定した分
function planTodayProfit(log) {
  log = log || readPlanLog();
  if (!dashData) return { known: false, total: log.bought.reduce((s, b) => s + realProfit(b.profit), 0), late: 0 };
  const m = dashModel(dashData);
  const sheet = (m.salesByDate[m.today] || {}).profit || 0; // dashModelで実売見込みに直してある
  // log.bought は想定利益で記録しているので実売見込みに直す
  const late = log.bought.filter(b => b.at >= (dashData.generatedAt || "")).reduce((s, b) => s + realProfit(b.profit), 0);
  return { known: true, total: sheet + late, late, sheet };
}

// 2026-11-26 ①：目標のリングゲージ。目標の3割・5割・7割の区切りで色が変わり、届いたら金色。
// （2026-12-01：目標が段によって変わるので、区切りも目標に対する割合にした）
function planMilestones() {
  return [0.3, 0.5, 0.7].map(r => Math.round(DAILY_PROFIT_GOAL * r / 100) * 100);
}
let planRingLastP = 0; // 前回表示した割合（ここから伸ばすアニメーションにする）
function planRingStage(profit) {
  const [m1, m2, m3] = planMilestones();
  if (profit >= DAILY_PROFIT_GOAL) return "done";
  if (profit >= m3) return "s3";
  if (profit >= m2) return "s2";
  if (profit >= m1) return "s1";
  return "s0";
}
function planRingHtml(profit, size) {
  size = size || 132;
  const stroke = Math.round(size * 0.09);
  const r = (size - stroke) / 2 - 2;
  const c = 2 * Math.PI * r;
  const p = Math.max(0, Math.min(1, profit / DAILY_PROFIT_GOAL));
  const ticks = planMilestones().map(v => {
    const a = (v / DAILY_PROFIT_GOAL) * 2 * Math.PI - Math.PI / 2;
    const r1 = r - stroke / 2 - 1, r2 = r + stroke / 2 + 1;
    const cx = size / 2, cy = size / 2;
    return `<line class="plan-ring-tick${profit >= v ? " is-passed" : ""}" x1="${cx + r1 * Math.cos(a)}" y1="${cy + r1 * Math.sin(a)}" x2="${cx + r2 * Math.cos(a)}" y2="${cy + r2 * Math.sin(a)}"/>`;
  }).join("");
  return `
    <div class="plan-ring stage-${planRingStage(profit)}" style="width:${size}px;height:${size}px">
      <svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" aria-hidden="true">
        <circle class="plan-ring-track" cx="${size / 2}" cy="${size / 2}" r="${r}" stroke-width="${stroke}"/>
        <circle class="plan-ring-bar" cx="${size / 2}" cy="${size / 2}" r="${r}" stroke-width="${stroke}"
          stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - planRingLastP)}" data-c="${c}" data-p="${p}"
          transform="rotate(-90 ${size / 2} ${size / 2})"/>
        ${ticks}
      </svg>
      <div class="plan-ring-center">
        <div class="plan-ring-value">${profit >= DAILY_PROFIT_GOAL ? "🎉" : ""}${dashYen(profit)}</div>
        <div class="plan-ring-goal">/ ${dashYen(DAILY_PROFIT_GOAL)}</div>
      </div>
    </div>`;
}
// innerHTMLで入れた直後に呼ぶ：前回の位置から今の位置までリングを伸ばす
function planRingAnimate(root) {
  root.querySelectorAll(".plan-ring-bar").forEach(el => {
    const c = Number(el.dataset.c), p = Number(el.dataset.p);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      el.style.strokeDashoffset = String(c * (1 - p));
    }));
    planRingLastP = p;
  });
}
function planNextMilestone(profit) {
  const v = [...planMilestones(), DAILY_PROFIT_GOAL].find(x => profit < x);
  return v ? { value: v, left: v - profit } : null;
}

// 2026-11-26 ②：仕入確定の直後に「+¥○」とリングが伸びる演出を出す（タップか2.6秒で消える）
function planCelebrate(added, before, after) {
  let el = document.getElementById("plan-celebrate");
  if (!el) {
    el = document.createElement("div");
    el.id = "plan-celebrate";
    el.className = "plan-celebrate hidden";
    el.addEventListener("click", () => el.classList.add("hidden"));
    document.body.appendChild(el);
  }
  const crossed = [...planMilestones(), DAILY_PROFIT_GOAL].filter(v => before < v && after >= v).pop();
  const done = after >= DAILY_PROFIT_GOAL;
  const next = planNextMilestone(after);
  const msg = done
    ? (crossed === DAILY_PROFIT_GOAL ? `今日の目標 ${dashYen(DAILY_PROFIT_GOAL)} 達成！` : `今日は目標から +${dashYen(after - DAILY_PROFIT_GOAL)}`)
    : crossed ? `${dashYen(crossed)} ライン突破！` : `今日あと ${dashYen(DAILY_PROFIT_GOAL - after)}`;
  const sub = !done && next ? `次の区切り ${dashYen(next.value)} まで あと ${dashYen(next.left)}` : "";
  planRingLastP = Math.max(0, Math.min(1, before / DAILY_PROFIT_GOAL));
  el.innerHTML = `
    <div class="plan-celebrate-box${crossed ? " is-crossed" : ""}${done ? " is-done" : ""}">
      <div class="plan-celebrate-plus">+${dashYen(added)}</div>
      ${planRingHtml(after, 120)}
      <div class="plan-celebrate-msg">${escapeHtml(msg)}</div>
      ${sub ? `<div class="plan-celebrate-sub">${escapeHtml(sub)}</div>` : ""}
    </div>`;
  el.classList.remove("hidden");
  planRingAnimate(el);
  clearTimeout(planCelebrate.timer);
  planCelebrate.timer = setTimeout(() => el.classList.add("hidden"), crossed ? 3600 : 2600);
}
function planNoteBought(key, profit, date) {
  if (date !== todayYmd() || !Number.isFinite(Number(profit))) return;
  const log = readPlanLog();
  log.bought.push({ key, profit: Number(profit), at: nowYmdHm() });
  writePlanLog(log);
}

function planCardFigures(card) {
  const price = Number(card.mercari_price);
  // カードの「利益額」と同じ（損益分岐点−価格）。2026-12-03：カート価格で計算した差益の方が少なければそちらを使う
  // 2026-12-17：セット品は1個あたりで計算してから個数を掛ける（price・profit はその出品を買ったときの合計）
  const n = setQty(card);
  const base = Number(card.pmax) - price / n;
  const cp = cartProfit(card);
  // 2026-12-14：売上管理シートの単利益に合わせて納品代行の外注費＋送料も引く
  //   （標準71円・大型1,030円。大型は販売数係のFBA手数料で判定、未取得なら標準）
  const outsource = card.qs && card.qs.large ? PLAN_OUTSOURCE_FEE_LARGE : PLAN_OUTSOURCE_FEE;
  const profit = Math.round(((cp != null && cp < base ? cp : base) - outsource) * n);
  const days = card.qs && card.qs.status === "ok" ? rankDays(card.qs) : null;
  const monthly = days && price > 0 ? (profit / price) * (30 / Math.max(days, 1)) : null;
  // 2026-12-17：お金の働き（バッジと同じ recoveryCalc）。目安が分からないカードは PLAN_UNKNOWN_DAYS 日として計算
  const rec = recoveryCalc(card, days == null ? PLAN_UNKNOWN_DAYS : days);
  return { price, profit, days, monthly, rec };
}

function buildTodayPlan(remaining, skipUrls) {
  // 2026-12-26：全部タブの「📋 今日のプラン」の印のために FR も候補に入れる（FRは値段の項目名が違うので allRankCard で読み替え）
  const pools = [{ src: "amacari", cards: poolCards("amacari") }, { src: "rt", cards: poolCards("rt") },
    { src: "furima", cards: poolCards("furima") }];
  const seen = new Set();
  const cands = [];
  pools.forEach(({ src, cards }) => cards.forEach(card => {
    if (skipUrls && skipUrls.has(cardListingUrl(card))) return;
    const f = planCardFigures(allRankCard(card, src));
    if (!Number.isFinite(f.price) || !Number.isFinite(f.profit) || f.price <= 0 || f.profit < PLAN_MIN_PROFIT) return;
    if (f.days == null) { if (!card.priority) return; }
    else if (f.days > PLAN_MAX_DAYS || f.monthly < PLAN_MIN_MONTHLY) return;
    if (!card.priority && card.thin_fast && (f.days == null || f.days > PLAN_THIN_MAX_DAYS)) return;
    // 2026-11-26：Amazon本体がいる商品はユーザーが相乗りを避けているので、プランには入れない（ARには出る）
    // 2026-12-03：本体が出品していてもカートを取っていなければ外さない（planAmazonBlocks）。カートなしは売れにくいので外す。
    if (planAmazonBlocks(card.qs)) return;
    if (card.qs && card.qs.buybox === "なし") return;
    // 2026-12-17：バッジが × のもの（2割引きでもいつもの仕入れに届かない）は、利益額が大きくてもお金が止まるので入れない
    if (!f.rec || f.rec.level === "ng") return;
    // 2026-11-26：様子見中（仕入れたばかりで売れ行き待ち）のASINもプランに入れない
    if (card.watch_until) return;
    const tier = card.priority ? 0 : card.thin_fast ? 1 : 2;
    cands.push({ card, src, tier, ...f });
  }));
  // 2026-12-03：枠（優先→薄利→通常）の順に埋めるのをやめ、1枚ごとの点数で選ぶ。
  //   ユーザーの考え：比率で分けたいのではなく、利益（薄利にしない）と回転（在庫を抱え込まない）のバランスをとりたい。月30万が目標。
  //   点数は planScore（2026-12-17からお金の働き×手残り）。プラン全体の平均の売れる目安は PLAN_AVG_DAYS_MAX 日以内に保つ。
  //   12/3時点では通常カードにも「15日以内に売れて差益が大きい」ものが多い（通常92枚中43枚）のに、
  //   優先3〜4枚で目標に届いてしまい通常は一度もプランに入っていなかった。
  cands.forEach(c => { c.score = planScore(c); });
  cands.sort((a, b) => b.score - a.score || b.profit - a.profit);
  const picks = [], spare = [];
  let sum = 0;
  const pickDays = [];
  const avgOk = (list, c) => {
    const d = planDaysForAvg(c);
    const all = list.concat([d]);
    return all.reduce((s, x) => s + x, 0) / all.length <= PLAN_AVG_DAYS_MAX;
  };
  // 2026-12-01：「あと○円」は実売見込みなので、カードの差益（想定）も実売見込みに直して足す
  for (const c of cands) {
    // 精査で多くが却下されるので、目標に届いても最低 PLAN_MIN_PICKS 枚は出す
    if ((sum >= remaining && picks.length >= PLAN_MIN_PICKS) || picks.length >= PLAN_MAX_PICKS) break;
    if (seen.has(c.card.asin)) continue;
    if (!avgOk(pickDays, c)) continue;
    seen.add(c.card.asin);
    picks.push(c);
    pickDays.push(planDaysForAvg(c));
    sum += realProfit(c.profit);
  }
  // 予備：点数の高い順に、まだ選んでいないもの（平均の歯止めで外れたものも含めて点数順）
  for (const c of cands) {
    if (spare.length >= PLAN_SPARE) break;
    if (seen.has(c.card.asin)) continue;
    seen.add(c.card.asin);
    spare.push(c);
  }
  return { picks, spare, sum, poolSize: cands.length };
}

// 2026-12-03：1枚ごとの点数（2026-12-17に作り直し）。売れる目安が分からないカード（優先だけ入る）は PLAN_UNKNOWN_DAYS 日として扱う。
function planDaysForAvg(c) { return c.days == null ? PLAN_UNKNOWN_DAYS : c.days; }
function planScore(c) {
  // 2026-12-17：お金の働き（速さと薄さのバランス）と手残りの額を半々で見る。率の高さは見ない。
  //   値引きしないと届かないもの（💬）は、交渉が通らないこともあるので下げる。
  const boost = c.tier === 0 ? PLAN_PRIORITY_BOOST : 1;
  const nego = c.rec.level === "nego" ? PLAN_NEGO_DISCOUNT : 1;
  return Math.sqrt(Math.max(0, c.rec.power) * Math.max(0, c.rec.net)) * boost * nego;
}

// 2026-12-03：プランの枠の内訳（例「⭐4・通常2・🔄1」）
function planMixLabel(picks) {
  if (!picks.length) return "";
  const n = [0, 1, 2].map(t => picks.filter(c => c.tier === t).length);
  const parts = [n[0] ? `⭐${n[0]}` : "", n[2] ? `通常${n[2]}` : "", n[1] ? `🔄${n[1]}` : ""].filter(Boolean);
  return `<br>内訳 ${parts.join("・")}`;
}

// 2026-12-03：📌 キープ中（仕入候補）。ユーザー：その場で「いったんキープ」にした商品を忘れて買い逃すことが多い。
//   12/3時点で仕入候補41件・うち8日以上前が19件。仕入候補にしてから PLAN_KEEP_DAYS 日以内のものをプランの上に出す。
//   「今日あと○円」には足さない（まだ買っていないので）。古いものは件数だけ出して仕入候補タブで整理してもらう。
const PLAN_KEEP_DAYS = 7;
let planKeepRequested = false;
function planKeepItems() {
  const items = (state.archiveLastItems || []).filter(i => i.judgment === "仕入れ対象");
  const withAge = items.map(i => ({ item: i, age: archiveAgeDays(archiveAddedAt(i)) }));
  // 2026-12-05：24時間たって決めてほしいもの（⏰）を先に
  const fresh = withAge.filter(x => x.age == null || x.age <= PLAN_KEEP_DAYS)
    .sort((a, b) => (keepIsDue(b.item) - keepIsDue(a.item)) || (archiveProfit(b.item) - archiveProfit(a.item)));
  const old = withAge.filter(x => x.age != null && x.age > PLAN_KEEP_DAYS);
  return { fresh, old };
}
function updatePlanTabBadge() {
  const tab = document.querySelector('.tab[data-view="plan"]');
  if (!tab || !state.archiveLastItems) return;
  const n = planKeepItems().fresh.length;
  tab.textContent = n ? `プラン 📌${n}` : "プラン";
}
function loadPlanKeep() {
  if (planKeepRequested) return;
  planKeepRequested = true;
  gasFetch("archive").then(data => {
    state.archiveLastItems = expireStaleKeeps(data.items || []);
    updatePlanTabBadge();
    if (dashData) renderPlan();
  }).catch(() => { planKeepRequested = false; });
}
function planKeepHtml() {
  if (!state.archiveLastItems) {
    return `<section class="dash-card plan-keep"><h3 class="plan-keep-title">📌 キープ中</h3><p class="dash-sub">読み込み中…</p></section>`;
  }
  const { fresh, old } = planKeepItems();
  if (!fresh.length && !old.length) return "";
  state.planKeepMap = new Map(fresh.map(x => [archiveKey(x.item), x.item]));
  const total = fresh.reduce((s, x) => s + Math.max(0, archiveProfit(x.item)), 0);
  const rows = fresh.map(({ item, age }) => {
    const name = String(item.name || "").replace(/\[[^\]]*\]/g, "").trim();
    const info = marketplaceInfo(item.mercari_url);
    return `
      <li class="plan-keep-item${keepIsDue(item) ? " keep-due" : ""}" data-key="${escapeAttr(archiveKey(item))}">
        ${item.image_url ? `<img class="plan-keep-thumb" src="${escapeAttr(item.image_url)}" alt="">` : `<div class="plan-keep-thumb"></div>`}
        <div class="plan-keep-info">
          ${keepIsDue(item) ? `<div class="keep-due-label">${keepDueLabel(item)}</div>` : ""}
          <div class="plan-keep-name">${escapeHtml(name.length > 40 ? name.slice(0, 40) + "…" : name)}</div>
          <div class="dash-plan-figs">
            <span>差益 <b>${formatYen(archiveProfit(item))}</b></span>
            <span>仕入 ${formatYen(item.mercari_price)}</span>
            <span class="${age != null && age >= 4 ? "plan-keep-old" : ""}">キープ${age == null ? "" : age === 0 ? " 今日から" : ` ${age}日目`}</span>
          </div>
          <div class="plan-keep-actions">
            <a class="${info.cls}" href="${escapeAttr(item.mercari_url)}">${info.label}で見る</a>
            <button data-keep-action="buy">仕入確定</button>
            <button data-keep-action="nego">交渉NG</button>
            <button data-keep-action="skip">見送る</button>
          </div>
        </div>
      </li>`;
  }).join("");
  return `
    <section class="dash-card plan-keep">
      <h3 class="plan-keep-title">📌 キープ中 ${fresh.length}件</h3>
      ${fresh.length ? `<p class="dash-sub">仕入候補にしたまま買っていない商品（${KEEP_EXPIRE_HOURS}時間たつと自動で見送り）。全部買えば 実売見込み <b>+${dashYen(realProfit(total))}</b>（「今日あと○円」には入れていません）。売れていないか確かめてから決めてください。</p>
      <ul class="plan-keep-list">${rows}</ul>` : ""}
      ${old.length ? `<p class="plan-keep-stale">${PLAN_KEEP_DAYS}日より前のキープが <b>${old.length}件</b> 残っています（売り切れている可能性が高い）。<button class="plan-keep-goto">仕入候補タブで整理する</button></p>` : ""}
    </section>`;
}

function dashPlanHtml(m) {
  const log = readPlanLog();
  // 集計より後にこの端末で仕入確定した分（集計にはまだ入っていない）も足す
  const tp = planTodayProfit(log);
  const todayProfit = tp.total, lateProfit = tp.late;
  // 2026-12-01：今の段（例 1日5,000円）に届いても止めず、最終目標（1日1万円）までは「上積み」としてカードを出し続ける
  //   （段に届いた日にプランが空になり、調子のいい日の勢いを止めていたため）
  const stageDone = todayProfit >= DAILY_PROFIT_GOAL;
  const target = stageDone ? Math.max(FINAL_DAILY_GOAL, DAILY_PROFIT_GOAL) : DAILY_PROFIT_GOAL;
  const remaining = Math.max(0, target - todayProfit);
  const head = `今日の仕入れ ${dashYen(todayProfit)}（実売見込み＝売上管理シートの想定利益×${REAL_PROFIT_FACTOR}${lateProfit ? `・うち直近の仕入確定 ${dashYen(lateProfit)}` : ""}）。今の段は月 ${goalYenLabel(GOAL_STAGES[goalStageIndex])}＝1日 ${dashYen(DAILY_PROFIT_GOAL)}`;
  // ③ 今日この端末で精査したカードの見込み（山に戻した＝取り消した分は数えない）
  const poolKeys = new Set(poolCards("amacari").concat(poolCards("rt")).map(cardKey));
  const evKeys = Object.keys(log.ev || {}).filter(k => !poolKeys.has(k));
  const evSum = evKeys.reduce((s, k) => s + (log.ev[k] || 0), 0);
  const evHtml = evKeys.length ? `
    <div class="plan-ev">
      <div class="plan-ev-main">🧮 今日の精査 <b>${evKeys.length}枚</b> ＝ 見込み <b>${dashYen(evSum)}</b> ぶんの仕事</div>
      <div class="plan-ev-sub">仕入れなかったカードも、見たぶんだけ当たりに近づいています（1枚の見込み＝差益×過去の仕入れ率：⭐優先${(PLAN_EV_RATE_PRIORITY * 100).toFixed(1)}%・通常${(PLAN_EV_RATE_NORMAL * 100).toFixed(1)}%）</div>
    </div>` : "";
  const next = planNextMilestone(todayProfit);
  const goalHtml = `
    <div class="plan-goal">
      ${planRingHtml(todayProfit)}
      <div class="plan-goal-text">
        ${remaining <= 0
          ? `<div class="dash-plan-done">✓ 今日 ${dashYen(target)} に届きました</div>`
          : stageDone
          ? `<div class="dash-plan-done">✓ 今日の段 ${dashYen(DAILY_PROFIT_GOAL)} に届きました</div>
             <div class="dash-plan-goal">ここからは上積み：${dashYen(target)} まで あと <strong>${dashYen(remaining)}</strong></div>`
          : `<div class="dash-plan-goal">今日あと <strong>${dashYen(remaining)}</strong></div>
             ${next && next.value < DAILY_PROFIT_GOAL ? `<div class="plan-goal-next">次の区切り ${dashYen(next.value)} まで あと ${dashYen(next.left)}</div>` : ""}`}
        <p class="dash-sub">${head}</p>
      </div>
    </div>`;
  const keepHtml = planKeepHtml();
  // 2026-12-26：カード一覧（本命・予備）はやめた（本人：あまり使っていない。精査は全部タブ1つにまとめる）。
  //   プランに選ばれるカードは、全部タブで「📋 今日のプラン」の印になる（allPlanKeys）。
  return `
    <section class="dash-card">
      ${goalHtml}
      ${evHtml}
      <p class="dash-sub">今日のプランに選ばれたカードは、全部タブで「📋 今日のプラン」の印が付きます（利益と回転のバランスの点数で、今日あと○円に届く分・5〜${PLAN_MAX_PICKS}枚）。</p>
    </section>
    ${keepHtml}`;
}

// 2026-12-26：全部タブで「📋 今日のプラン」の印を付けるカード（buildTodayPlan の本命）。キーは allKey
function allPlanKeys(skipUrls) {
  const tp = planTodayProfit();
  const stageDone = tp.total >= DAILY_PROFIT_GOAL;
  const target = stageDone ? Math.max(FINAL_DAILY_GOAL, DAILY_PROFIT_GOAL) : DAILY_PROFIT_GOAL;
  const remaining = Math.max(0, target - tp.total);
  const plan = buildTodayPlan(remaining <= 0 ? target : remaining, skipUrls);
  return new Set(plan.picks.map(c => allKey(c.src, c.card)));
}
// 2026-11-24：ユーザー希望でログタブから独立した「プラン」タブにした。
// 今日の仕入れ額（想定利益）はダッシュボードの集計を使う（10分キャッシュ）。
// RTのカードは未読み込みなら裏で読み込み、届いたら組み直す。
let planRtRequested = false;
async function loadPlan(fresh) {
  const body = document.getElementById("plan-body");
  const updated = document.getElementById("plan-updated");
  if (!state.rtCards.length && !planRtRequested) {
    planRtRequested = true;
    loadRtCards().then(renderPlan);
  }
  // 2026-12-03：📌 キープ中（仕入候補）も裏で読む。「↻ 組み直す」では読み直す
  if (fresh === true) planKeepRequested = false;
  if (fresh === true || !state.archiveLastItems) loadPlanKeep();
  // プランのモードのまま、プランのカードがもう山に無ければ終わらせる
  if (state.planReview && !state.planReview.keys.some(k => !state.planReview.judged[k] && planReviewInPool(k))) endPlanReview(false);
  if (dashData && fresh !== true) renderPlan();
  else body.innerHTML = '<p class="log-loading">読み込み中…</p>';
  updated.textContent = "読み込み中…";
  try {
    const data = await gasFetch("dashboard", fresh === true ? { fresh: "1" } : undefined);
    if (data.error) throw new Error(data.error);
    dashData = data;
    applyRankReview(data.rankReview);
    renderPlan();
  } catch (e) {
    updated.textContent = "";
    if (!dashData) body.innerHTML = '<p class="log-loading">読み込みに失敗しました。</p>';
  }
}

// 2026-12-30：仕入れ予算を「段」に作り替え（12/26の「月30万の利益に届く量＝月68万円」は遠すぎて毎日赤字表示になるため）。
// 月の仕入れ額を 40→45→50万円と上げる。どの段かは毎晩 sell_actual.py stage_info が決める（スマホでもPCでも同じ）。
// 上がる条件：売れるまでの平均が40日以内（直近90日）・売れた商品の仕入れ額が前の月より増えた。
// 1個の仕入れ値は、最近の仕入れの平均（売上管理シート）を使う。お金は「お金の地図」の合計（入金待ち＋在庫＋未着）
const BUDGET_STAGES = [400000, 450000, 500000]; // 段の数を変えたら sell_actual.py STAGE_COUNT も直す
const BUDGET_PAYOUT_DAYS = 7;        // 売れてから入金までの平均
const BUDGET_BUY_RATE = 0.55;        // 仕入れ対象にしたうち、実際に買える割合（12月の実績 50〜59%）
const BUDGET_BRAKE_GAP = 150000;     // 直近30日の仕入れが、戻ったお金よりこれ以上多ければブレーキ
const BUDGET_BRAKE_SLOW = 0.4;       // 在庫のうち売れ残り（赤・橙）がこれ以上ならブレーキ
function planBudgetHtml(d) {
  const a = d.actual || {}, st = a.stage || {};
  const yen = v => `¥${Math.round(v).toLocaleString()}`;
  const man = v => `${Math.round(v / 10000)}万円`;
  const ymd = x => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
  const monLabel = s => `${Number(String(s).slice(5, 7))}月`;
  const idx = Math.min(BUDGET_STAGES.length - 1, Math.max(0, st.idx || 0));
  const needCost = BUDGET_STAGES[idx];
  const now = new Date(`${todayYmd()}T00:00:00`);
  const dim = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const dayNo = now.getDate(), ym = todayYmd().slice(0, 7);
  const sales = d.sales || {}, days = sales.days || [], months = sales.months || [];
  const mon = months.find(x => x.month === ym) || { count: 0, cost: 0 };
  const today = days.find(x => x.date === todayYmd()) || { count: 0, cost: 0 };
  const sumSince = from => days.filter(x => x.date >= from && x.date <= todayYmd()).reduce((t, x) => t + (x.cost || 0), 0);

  // 1個の仕入れ値：今月と先月の仕入れの平均
  const recent = months.slice(-2);
  const rc = recent.reduce((t, x) => t + (x.count || 0), 0), rs = recent.reduce((t, x) => t + (x.cost || 0), 0);
  const unitCost = rc >= 10 && rs > 0 ? rs / rc : (a.unitCost || 2600);
  const perDayCost = needCost / dim, perDayUnits = perDayCost / unitCost;
  const leftCost = Math.max(0, perDayCost - (today.cost || 0));
  const leftUnits = Math.ceil(leftCost / unitCost);

  // 今週（月曜はじまり）：足りない日は、CやDで埋めずに週の中で取り戻す
  const monday = new Date(now); monday.setDate(now.getDate() - (now.getDay() + 6) % 7);
  const weekCost = sumSince(ymd(monday)), weekNeed = perDayCost * 7;
  const weekLeft = Math.max(0, weekNeed - weekCost);

  const paceCost = needCost * dayNo / dim;
  const ratio = (mon.cost || 0) / paceCost;
  // 月の初めの3日は1〜2個の差で大きくぶれるので、赤にはしない
  const cls = ratio >= 0.95 ? "bud-ok" : ratio >= 0.7 || dayNo <= 3 ? "bud-mid" : "bud-ng";

  const steps = `<div class="bud-steps">${BUDGET_STAGES.map((v, i) =>
    `<span class="${i === idx ? "on" : i < idx ? "done" : ""}">月${man(v)}</span>`).join("")}</div>`;

  // お金のブレーキ。戻ったお金＝直近30日の入金＋今の入金待ち
  const mo = d.money || {};
  const from30 = new Date(now); from30.setDate(now.getDate() - 29);
  const spent30 = sumSince(ymd(from30)), back30 = (mo.paid30 || 0) + (mo.pending || 0);
  const slowRate = mo.stockCost ? (mo.stockSlowCost || 0) / mo.stockCost : 0;
  const why = [];
  if (back30 > 0 && spent30 - back30 >= BUDGET_BRAKE_GAP) why.push(`直近30日の仕入れ ${yen(spent30)} が、戻ったお金 ${yen(back30)} より ${yen(spent30 - back30)} 多い`);
  if (slowRate >= BUDGET_BRAKE_SLOW) why.push(`在庫の${Math.round(slowRate * 100)}%が売れ残り`);
  const brakeHtml = why.length ? `<div class="bud-brake">🛑 今週は仕入れを抑えて、売り場作業を優先<br><small>${why.join("／")}</small></div>` : "";

  // 次の段へ上がる条件
  let condHtml = "", resultHtml = "";
  if (st.start) {
    const maxDays = st.maxDays || 40;
    const mark = ok => ok ? "✅" : "⬜";
    const last = idx >= BUDGET_STAGES.length - 1;
    const started = st.month >= st.start;
    const okDays = st.days90 != null && st.days90 <= maxDays;
    condHtml = `<div class="bud-cond"><b>${last ? "この段を保てているか" : `月${man(BUDGET_STAGES[idx + 1])}に上がる条件（月ごとに判定）`}</b>
      <div>${mark(okDays)} 売れるまで平均 <b>${st.days90 == null ? "－" : st.days90 + "日"}</b>（${maxDays}日以内）</div>
      <div>${mark(started && st.sold > st.soldPrev)} ${monLabel(st.month)}に売れた商品の仕入れ額 <b>${yen(st.sold)}</b>${started ? `（${monLabel(st.month)}中に先月の ${yen(st.soldPrev)} を超える）` : `（${monLabel(st.start)}はこれを超えるのが目標）`}</div></div>`;
    const detail = j => `平均${j.days == null ? "－" : j.days + "日"}${j.okDays ? "○" : "×"}・売れた分 ${yen(j.soldPrev)}→${yen(j.sold)}${j.okCost ? "○" : "×"}`;
    if (st.waiting) {
      resultHtml = `<div class="bud-row">${monLabel(st.waiting.month)}の判定は${st.fixDay || 8}日（入金明細がそろうのを待っています）。今の見込み：<b>${st.waiting.up ? (last ? "条件クリア" : "上がる") : "もう1か月続ける"}</b>（${detail(st.waiting)}）</div>`;
    } else if (st.last) {
      const up = st.last.up && st.last.stage < idx;
      resultHtml = up
        ? `<div class="bud-up">🎉 ${monLabel(st.last.month)}は条件クリア。月${man(needCost)}に上がりました<br><small>${detail(st.last)}</small></div>`
        : `<div class="bud-row">${monLabel(st.last.month)}の判定：<b>${st.last.up ? "条件クリア" : `月${man(needCost)}をもう1か月続ける`}</b>（${detail(st.last)}）</div>`;
    }
  }

  // 中身のバランス（答え合わせ_明細・仕入れた日のランク）
  const mx = d.budgetMix;
  let mixHtml = "";
  if (mx && mx.units) {
    const pc = n => `${Math.round(n / mx.units * 100)}%`;
    mixHtml = `<div class="bud-row">中身（今月${mx.units}個）：合格S〜B <b>${pc(mx.pass)}</b>・売れる目安30日以内 <b>${pc(mx.fast)}</b>`
      + (mx.slow ? `・<span class="bud-warn">45日超か目安なし ${pc(mx.slow)}</span>` : "") + `</div>`;
  }
  // 回っているお金：この段に要る額＝月の仕入れ額×（売れるまで＋入金まで）÷30
  const avgDays = a.avgDays || 40;
  const have = (mo.pending || 0) + (mo.stockCost || 0) + (mo.arrCost || 0);
  const needCap = needCost * (avgDays + BUDGET_PAYOUT_DAYS) / 30;
  const capHtml = have > 0 ? `<div class="bud-row">回っているお金：${yen(have)}／この段に必要 約${yen(needCap)}`
    + (have < needCap ? `（あと${yen(needCap - have)}）` : "") + `</div>` : "";

  return `<section class="bud-box ${cls}">
    <div class="bud-title">💰 仕入れの段${st.start && ym < st.start ? `（${monLabel(st.start)}から）` : ""}</div>
    ${steps}${brakeHtml}${resultHtml}
    <div class="bud-big">今日：あと <b>${yen(leftCost)}</b>・約<b>${leftUnits}個</b><small>（1日の目安 ${yen(perDayCost)}・約${Math.round(perDayUnits)}個＝仕入れ対象 ${Math.ceil(perDayUnits / BUDGET_BUY_RATE)}件）</small></div>
    <div class="bud-row">今週：<b>${yen(weekCost)}</b>／目安 ${yen(weekNeed)}${weekLeft > 0 ? `（日曜までにあと${yen(weekLeft)}）` : "（✅ 届きました）"}</div>
    <div class="bud-row">今月：<b>${mon.count || 0}個・${yen(mon.cost || 0)}</b>／今日までの目安 ${yen(paceCost)}（${Math.round(ratio * 100)}%）</div>
    ${mixHtml}${capHtml}${condHtml}
    <div class="bud-note">目安に届かない日も、CやDのカードで埋めない。足りない分は今週の中で取り戻す。</div>
  </section>`;
}

function renderPlan() {
  if (!dashData) return;
  const m = dashModel(dashData);
  document.getElementById("plan-updated").textContent =
    `今日の仕入れは ${dashData.generatedAt} 時点`;
  const body = document.getElementById("plan-body");
  body.innerHTML = planBudgetHtml(dashData) + dashPlanHtml(m);
  planRingAnimate(body);
}

document.getElementById("plan-refresh").addEventListener("click", () => loadPlan(true));

// 画面を切り替える（タブのload＝再読み込みはしない。並べ替えた山を崩さないため）
function showViewNoLoad(view) {
  // プランから元のAR・RTタブへ飛ぶときは、元のタブを出しておく（どのタブにいるか分かるように）
  if (OLD_VIEWS.includes(view)) {
    tabsNav.classList.add("show-old");
    document.getElementById("tab-more").textContent = "元 ▴";
  }
  els.tabs.forEach(t => t.classList.toggle("active", t.dataset.view === view));
  Object.entries(VIEWS).forEach(([key, v]) => v.el.classList.toggle("hidden", key !== view));
  window.scrollTo(0, 0);
}

// 「プランの順に精査する」：プランのカード（本命→予備の順）を各山の先頭へ並べ、ARから始める。
// 判定して戻ってくると、却下した分が差し替わったプランが出る。
let lastPlan = null;
function startPlanReview() {
  if (!lastPlan) return;
  const order = [...lastPlan.picks, ...lastPlan.spare];
  // 2026-12-03：プランのモードに入る（カードを青に・上部を青に・最後の1枚で「プラン完了」）
  state.planReview = {
    keys: order.map(c => cardKey(c.card)),
    tiers: Object.fromEntries(order.map(c => [cardKey(c.card), c.tier])),
    judged: {},
  };
  document.body.classList.add("plan-mode");
  [["amacari", "cards", "skipStack"], ["rt", "rtCards", "rtSkipStack"]].forEach(([src, cardsKey, skipKey]) => {
    const keys = order.filter(c => c.src === src).map(c => cardKey(c.card));
    if (!keys.length) return;
    const set = new Set(keys);
    pullFromLate(src, set);
    const front = keys.map(k => state[cardsKey].find(c => cardKey(c) === k)).filter(Boolean);
    state[cardsKey] = front.concat(state[cardsKey].filter(c => !set.has(cardKey(c))));
    state[skipKey] = (state[skipKey] || []).filter(c => !set.has(cardKey(c)));
  });
  const arFirst = order.some(c => c.src === "amacari");
  renderStack();
  if (state.rtCards.length) renderRtStack();
  showViewNoLoad(arFirst ? "review" : "rt");
  if (arFirst && order.some(c => c.src === "rt")) showToast("ARのプランが終わったらRTタブにも続きがあります");
}

// プランの行をタップ → そのカードを山の先頭に出して、そのタブへ（再読み込みはしない）
document.getElementById("plan-body").addEventListener("click", async e => {
  if (e.target.closest("#plan-start-btn")) { startPlanReview(); return; }
  // 2026-12-03：📌 キープ中の操作
  if (e.target.closest(".plan-keep-goto")) {
    els.archiveModeSelect.value = "normal";
    document.querySelector('.tab[data-view="archive"]').click();
    return;
  }
  const keepBtn = e.target.closest("button[data-keep-action]");
  if (keepBtn) {
    const li = keepBtn.closest(".plan-keep-item");
    const item = (state.planKeepMap || new Map()).get(li.dataset.key);
    if (!item) return;
    if (keepBtn.dataset.keepAction === "buy") {
      // 仕入候補タブの「購入済みにする」と同じ（売上管理シートへの記録・Amazon出品まで）
      openPurchaseModal(item, "archive", "archive");
      return;
    }
    if (keepBtn.dataset.keepAction === "nego") {
      // 2026-12-05：交渉が通らなかった → この値段のままでの数字を出して2択に
      const info = li.querySelector(".plan-keep-info");
      if (!info.querySelector(".keep-nego")) {
        info.insertAdjacentHTML("beforeend", negoPanelHtml(item, 'data-keep-action="buy"', 'data-keep-action="nego-skip"'));
      }
      keepBtn.disabled = true;
      return;
    }
    const negoSkip = keepBtn.dataset.keepAction === "nego-skip";
    if (!negoSkip && !confirm("このキープを見送ります（却下：未購入）。よろしいですか？")) return;
    keepBtn.disabled = true;
    try {
      await gasPost(archiveJudgeAction(item), { row: item.row, url: item.mercari_url, judgment: "却下", reason: negoSkip ? NEGO_FAIL_REASON : "未購入", noLog: true });
      dropArchiveItem(archiveKey(item));
      refreshPendingPurchaseBadge();
      updatePlanTabBadge();
      renderPlan();
    } catch (err) {
      keepBtn.disabled = false;
      alert("更新に失敗しました。");
    }
    return;
  }
  const btn = e.target.closest(".dash-plan-open");
  if (!btn) return;
  const isRt = btn.dataset.src === "rt";
  const cardsKey = isRt ? "rtCards" : "cards";
  const skipKey = isRt ? "rtSkipStack" : "skipStack";
  pullFromLate(isRt ? "rt" : "amacari", new Set([btn.dataset.key]));
  const idx = state[cardsKey].findIndex(c => cardKey(c) === btn.dataset.key);
  if (idx < 0) { showToast("そのカードはもう判定済みです"); return; }
  const [card] = state[cardsKey].splice(idx, 1);
  state[cardsKey].unshift(card);
  state[skipKey] = (state[skipKey] || []).filter(c => cardKey(c) !== btn.dataset.key);
  if (isRt) renderRtStack(); else renderStack();
  showViewNoLoad(isRt ? "rt" : "review");
});

// --- ② 今日やること ---
function dashTodoHtml(m) {
  const items = [];
  (m.d.health || []).forEach(h => {
    if (h.key === "sales") return; // 売上管理シートの未記入は下で別に出す
    if (h.key === "backlog") {
      if (h.count > h.warnCount) items.push({ lv: "warn", text: `新型番の価格調査待ちが ${h.count.toLocaleString()}件 たまっています`, sub: `${h.note} を実行` });
      return;
    }
    if (h.hours == null || h.hours > h.warnHours) {
      items.push({ lv: "warn", text: `${h.label}が${h.hours == null ? "見つかりません" : `${dashHours(h.hours)}で止まっています`}`, sub: h.note });
    }
  });
  const c = m.d.cards || {};
  if (c.priorityCards > 0) {
    items.push({ lv: "do", text: `ARの優先カードが ${c.priorityCards}枚 あります。先に見ましょう`, sub: `優先カードの仕入れ率は7.7%（通常0.6%）・${(c.at || "").slice(5, 16)}時点` });
  }
  if (c.thinFastCards > 0) {
    items.push({ lv: "do", text: `緑の高回転・薄利カードが ${c.thinFastCards}枚 あります`, sub: "売れる目安30日以内。優先カードの次に" });
  }
  if (m.win && m.win.rate > 0 && m.win.avg > 0) {
    const need = Math.ceil(DAILY_PROFIT_GOAL / (m.win.rate * m.win.avg));
    const left = Math.max(0, need - m.todayReviews);
    items.push({
      lv: left > 0 ? "do" : "good",
      text: left > 0 ? `今日の精査はあと ${left.toLocaleString()}枚 が目安です` : "今日の精査は目安の枚数に届きました",
      sub: `今日 ${m.todayReviews.toLocaleString()}枚 ／ 目安 ${need.toLocaleString()}枚（今の仕入れ率と1個の利益で今の段の1日 ${dashYen(DAILY_PROFIT_GOAL)} に届く枚数）`,
    });
  }
  const p = m.d.pending || {};
  if (p.olderThan7 > 0) {
    items.push({ lv: "do", text: `仕入れ対象のまま7日以上たった商品が ${p.olderThan7}件 あります`, sub: "仕入候補タブで「購入済み」か「結局買わなかった」に整理" });
  }
  if (m.unenteredDays != null && m.unenteredDays >= 3) {
    items.push({ lv: "info", text: `売上管理シートが ${dashMd(dashAddDays(m.last, 1))}から${m.unenteredDays}日分 未記入です`, sub: "記入すると利益と逆算の数字が今に追いつきます" });
  }
  if (!items.length) items.push({ lv: "good", text: "やることは全部片付いています", sub: "" });

  const icon = { warn: "⚠", do: "▶", info: "ℹ", good: "✓" };
  return `
    <section class="dash-card">
      <h3 class="dash-title">今日やること</h3>
      <ul class="dash-todo">
        ${items.map(it => `
          <li class="dash-todo-item is-${it.lv}">
            <span class="dash-todo-icon" aria-hidden="true">${icon[it.lv]}</span>
            <div><div class="dash-todo-text">${escapeHtml(it.text)}</div>${it.sub ? `<div class="dash-todo-sub">${escapeHtml(it.sub)}</div>` : ""}</div>
          </li>`).join("")}
      </ul>
    </section>`;
}

// --- ③ 逆算（精査 × 仕入れ率 × 1個の利益） ---
function dashLeverHtml(m) {
  const w = m.win;
  if (!w || !w.rev) {
    return `<section class="dash-card"><h3 class="dash-title">逆算</h3><p class="dash-sub">精査の記録と売上管理シートの記入が重なる日がまだありません。</p></section>`;
  }
  const p = m.prevWin;
  const ch = (cur, prev) => (p && prev > 0 ? cur / prev - 1 : null);
  const levers = [
    { key: "rev", label: "精査", value: `${Math.round(w.revPerDay).toLocaleString()}<small>枚/日</small>`, change: ch(w.revPerDay, p && p.revPerDay) },
    { key: "rate", label: "仕入れ率", value: `${(w.rate * 100).toFixed(2)}<small>%</small>`, change: ch(w.rate, p && p.rate) },
    { key: "avg", label: "1個の利益", value: `${dashYen(w.avg)}`, change: ch(w.avg, p && p.avg) },
  ];
  // 前の期間より一番下がった数字を「改善ポイント」として目立たせる
  const worst = levers.filter(l => l.change != null && l.change < -0.05).sort((a, b) => a.change - b.change)[0];
  const pct = w.perDay / DAILY_PROFIT_GOAL;
  const g = w.perDay > 0 ? DAILY_PROFIT_GOAL / w.perDay : null;
  const f = g ? Math.sqrt(g) : null;
  const short = w.n < 7 ? "・データ蓄積中" : "";

  const leverBox = l => `
    <div class="dash-lever${worst && worst.key === l.key ? " is-down" : ""}">
      <div class="dash-lever-label">${l.label}</div>
      <div class="dash-lever-value">${l.value}</div>
      <div class="dash-lever-delta">${l.change == null ? "比較なし" : `${l.change >= 0 ? "▲" : "▼"} 前の期間 ${l.change >= 0 ? "+" : "−"}${Math.abs(Math.round(l.change * 100))}%`}</div>
    </div>`;

  let need = "";
  if (g && g > 1) {
    need = `
      <div class="dash-need">
        <div class="dash-need-head">1日 ${dashYen(DAILY_PROFIT_GOAL)} に届くには、どれか1つなら <strong>${g.toFixed(1)}倍</strong> に</div>
        <ul>
          <li><span>精査</span><b>${Math.ceil(w.revPerDay * g).toLocaleString()}枚/日</b></li>
          <li><span>仕入れ率</span><b>${(w.rate * g * 100).toFixed(2)}%</b></li>
          <li><span>1個の利益</span><b>${dashYen(w.avg * g)}</b></li>
        </ul>
        <p class="dash-sub">2つを少しずつなら、精査 ${Math.ceil(w.revPerDay * f).toLocaleString()}枚/日 と 仕入れ率 ${(w.rate * f * 100).toFixed(2)}%（各${f.toFixed(1)}倍）。優先カードを先に見ると、同じ枚数でも仕入れ率が上がります。</p>
      </div>`;
  } else if (g) {
    need = `<div class="dash-need"><div class="dash-need-head">この期間は目標ペースに届いています ✓</div></div>`;
  }

  return `
    <section class="dash-card">
      <h3 class="dash-title">逆算：1日の利益 ＝ 精査 × 仕入れ率 × 1個の利益</h3>
      <p class="dash-sub">${dashMd(w.from)}〜${dashMd(w.to)}（${w.n}日${short}）・精査 ${w.rev.toLocaleString()}枚 → 仕入れ ${w.cnt}個 → ${dashYen(w.profit)}${p ? ` ／ 比較：${dashMd(p.from)}〜${dashMd(p.to)}` : ""}</p>
      <div class="dash-eq">
        ${leverBox(levers[0])}<span class="dash-op">×</span>${leverBox(levers[1])}<span class="dash-op">×</span>${leverBox(levers[2])}
      </div>
      <div class="dash-eq-result">
        <span class="dash-op">＝</span><strong>${dashYen(w.perDay)}<small>/日</small></strong>
        <div class="dash-meter dash-meter-sm"><div class="dash-meter-fill${pct >= 1 ? " is-done" : ""}" style="width:${Math.min(100, pct * 100).toFixed(1)}%"></div></div>
        <span class="dash-eq-pct">目標の${Math.round(pct * 100)}%</span>
      </div>
      ${worst ? `<p class="dash-callout">▼ <b>${worst.label}</b>が前の期間より${Math.abs(Math.round(worst.change * 100))}%下がっています。ここを戻すのが一番の近道です。</p>` : ""}
      ${need}
    </section>`;
}

// --- ④ 日別の利益・精査枚数（棒グラフ） ---
function dashDailyHtml(m) {
  const days = [];
  for (let i = 27; i >= 0; i--) days.push(dashAddDays(m.today, -i));
  const profitItems = days.map((x, i) => {
    const s = m.salesByDate[x];
    const unentered = !m.last || x > m.last;
    return {
      value: s ? s.profit : 0,
      muted: unentered,
      label: i % 7 === 0 || i === days.length - 1 ? dashMd(x) : "",
      tip: unentered ? `${dashMdw(x)} 売上管理シート未記入` : `${dashMdw(x)} ${dashYen(s ? s.profit : 0)}・${s ? s.count : 0}個`,
    };
  });
  const revDays = days.filter(x => m.reviews.firstDate && x >= m.reviews.firstDate);
  const revItems = revDays.map((x, i) => {
    const r = m.revByDate[x] || { total: 0, targets: 0 };
    return {
      value: r.total,
      label: i % 7 === 0 || i === revDays.length - 1 ? dashMd(x) : "",
      tip: `${dashMdw(x)} 精査 ${r.total.toLocaleString()}枚・仕入れ対象 ${r.targets}枚`,
    };
  });
  return `
    <section class="dash-card">
      <h3 class="dash-title">日別の利益（直近4週間）</h3>
      <div class="dash-chart">
        ${dashBarSvg(profitItems, { goal: DAILY_PROFIT_GOAL, goalLabel: `目標 ${dashCompact(DAILY_PROFIT_GOAL)}`, yen: true })}
        <p class="dash-tip">棒をタップすると金額が出ます。灰色の帯は売上管理シートが未記入の日です。</p>
      </div>
      ${revItems.length ? `
      <h3 class="dash-title dash-title-gap">日別の精査枚数</h3>
      <div class="dash-chart">
        ${dashBarSvg(revItems, { height: 110, soft: true })}
        <p class="dash-tip">${dashMd(m.reviews.firstDate)}から記録（11/22までは検知日ベースの推定）。</p>
      </div>` : ""}
    </section>`;
}

// 縦棒グラフ（1系列）。items: [{value, label, tip, muted}]
function dashBarSvg(items, opt = {}) {
  const W = 340, H = opt.height || 150, padL = 34, padR = 8, padT = 16, padB = 20;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const maxV = dashNiceMax(Math.max(opt.goal || 0, ...items.map(x => x.value)) * 1.08);
  const y = v => padT + plotH - (v / maxV) * plotH;
  const n = items.length;
  const slot = plotW / n;
  const bw = Math.min(24, Math.max(3, slot * 0.68));
  const parts = [];
  // 未記入の帯
  const firstMuted = items.findIndex(x => x.muted);
  if (firstMuted >= 0) {
    const bx = padL + firstMuted * slot;
    parts.push(`<rect x="${bx}" y="${padT}" width="${padL + plotW - bx}" height="${plotH}" fill="${DASH_COLOR.band}" rx="4"/>`);
    parts.push(`<text x="${bx + 4}" y="${padT + 11}" class="dash-ax">未記入</text>`);
  }
  // 目盛り（0・半分・最大）
  [0, maxV / 2, maxV].forEach(v => {
    parts.push(`<line x1="${padL}" x2="${padL + plotW}" y1="${y(v)}" y2="${y(v)}" stroke="${v === 0 ? "#c3c2b7" : DASH_COLOR.grid}" stroke-width="1"/>`);
    parts.push(`<text x="${padL - 5}" y="${y(v) + 3.5}" text-anchor="end" class="dash-ax">${dashCompact(v)}</text>`);
  });
  items.forEach((it, i) => {
    const x = padL + i * slot + (slot - bw) / 2;
    const h = Math.max(0, (it.value / maxV) * plotH);
    if (h > 0) {
      const r = Math.min(4, bw / 2, h);
      const top = padT + plotH - h, bot = padT + plotH;
      parts.push(`<path class="dash-bar" d="M${x},${bot}V${top + r}Q${x},${top} ${x + r},${top}H${x + bw - r}Q${x + bw},${top} ${x + bw},${top + r}V${bot}Z" fill="${opt.soft ? DASH_COLOR.barSoft : DASH_COLOR.bar}"/>`);
    }
    if (it.label) parts.push(`<text x="${padL + i * slot + slot / 2}" y="${H - 5}" text-anchor="middle" class="dash-ax">${it.label}</text>`);
    parts.push(`<rect class="dash-hit" x="${padL + i * slot}" y="${padT}" width="${slot}" height="${plotH}" fill="transparent" data-tip="${escapeAttr(it.tip)}"/>`);
  });
  if (opt.goal) {
    const gy = y(opt.goal);
    parts.push(`<line x1="${padL}" x2="${padL + plotW}" y1="${gy}" y2="${gy}" stroke="${DASH_COLOR.ink2}" stroke-width="1.5"/>`);
    parts.push(`<text x="${padL + 2}" y="${gy - 4}" class="dash-ax dash-ax-strong">${opt.goalLabel || ""}</text>`);
  }
  return `<svg class="dash-svg" viewBox="0 0 ${W} ${H}" role="img">${parts.join("")}</svg>`;
}

// --- ⑤ 今月の進み具合（累計の折れ線） ---
function dashPaceHtml(m) {
  const [yy, mm] = m.monthKey.split("-").map(Number);
  const dim = new Date(yy, mm, 0).getDate();
  const goalTotal = DAILY_PROFIT_GOAL * dim;
  let cum = 0;
  const pts = [{ day: 0, v: 0 }];
  for (let day = 1; day <= m.monthDays; day++) {
    const ymd = `${m.monthKey}-${String(day).padStart(2, "0")}`;
    cum += (m.salesByDate[ymd] || {}).profit || 0;
    pts.push({ day, v: cum, ymd });
  }
  const W = 340, H = 170, padL = 38, padR = 12, padT = 14, padB = 20;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const maxV = dashNiceMax(Math.max(goalTotal, cum) * 1.02);
  const x = dd => padL + (dd / dim) * plotW;
  const y = v => padT + plotH - (v / maxV) * plotH;
  const parts = [];
  [0, maxV / 2, maxV].forEach(v => {
    parts.push(`<line x1="${padL}" x2="${padL + plotW}" y1="${y(v)}" y2="${y(v)}" stroke="${v === 0 ? "#c3c2b7" : DASH_COLOR.grid}" stroke-width="1"/>`);
    parts.push(`<text x="${padL - 5}" y="${y(v) + 3.5}" text-anchor="end" class="dash-ax">${dashCompact(v)}</text>`);
  });
  [1, 8, 15, 22, 29].filter(dd => dd <= dim).forEach(dd => {
    parts.push(`<text x="${x(dd)}" y="${H - 5}" text-anchor="middle" class="dash-ax">${mm}/${dd}</text>`);
  });
  // 目標ペース（1日1万円の直線）
  parts.push(`<line x1="${x(0)}" y1="${y(0)}" x2="${x(dim)}" y2="${y(goalTotal)}" stroke="${DASH_COLOR.muted}" stroke-width="1.5"/>`);
  parts.push(`<text x="${x(dim) - 2}" y="${y(goalTotal) - 6}" text-anchor="end" class="dash-ax">目標ペース ${dashCompact(goalTotal)}</text>`);
  if (pts.length > 1) {
    const poly = pts.map(p => `${x(p.day).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
    parts.push(`<polygon points="${x(0)},${y(0)} ${poly} ${x(pts[pts.length - 1].day)},${y(0)}" fill="${DASH_COLOR.bar}" opacity="0.1"/>`);
    parts.push(`<polyline points="${poly}" fill="none" stroke="${DASH_COLOR.bar}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
    const e = pts[pts.length - 1];
    parts.push(`<circle cx="${x(e.day)}" cy="${y(e.v)}" r="4.5" fill="${DASH_COLOR.bar}" stroke="#fff" stroke-width="2"/>`);
    const anchor = e.day > dim * 0.7 ? "end" : "start";
    parts.push(`<text x="${x(e.day) + (anchor === "end" ? -8 : 8)}" y="${y(e.v) + 4}" text-anchor="${anchor}" class="dash-ax dash-ax-strong">${dashYen(e.v)}</text>`);
    pts.slice(1).forEach(p => {
      const goalAt = DAILY_PROFIT_GOAL * p.day;
      parts.push(`<rect class="dash-hit" x="${x(p.day - 0.5)}" y="${padT}" width="${plotW / dim}" height="${plotH}" fill="transparent" data-tip="${escapeAttr(`${dashMdw(p.ymd)}まで 累計 ${dashYen(p.v)}（目標ペース ${dashYen(goalAt)}・差 ${p.v - goalAt >= 0 ? "+" : "−"}${dashYen(Math.abs(p.v - goalAt))}）`)}"/>`);
    });
  }
  const lastGoal = DAILY_PROFIT_GOAL * m.monthDays;
  const gap = cum - lastGoal;
  return `
    <section class="dash-card">
      <h3 class="dash-title">今月の進み具合（累計）</h3>
      <div class="dash-chart">
        <svg class="dash-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="今月の累計利益と目標ペース">${parts.join("")}</svg>
        <p class="dash-tip">${m.monthDays ? `${dashMd(m.last)}時点で目標ペースより ${gap >= 0 ? "+" : "−"}${dashYen(Math.abs(gap))}。線をタップすると日ごとの累計が出ます。` : "今月の記入はまだありません。"}</p>
      </div>
      <div class="dash-legend"><span><i style="background:${DASH_COLOR.bar}"></i>実績（実売見込み＝想定利益×${REAL_PROFIT_FACTOR}）</span><span><i style="background:${DASH_COLOR.muted}"></i>目標ペース（今の段・1日 ${dashYen(DAILY_PROFIT_GOAL)}）</span></div>
    </section>`;
}

// --- ⑥ ルート別 ---
function dashRouteHtml(m) {
  if (!m.last) return "";
  const from = [dashAddDays(m.last, -27), m.reviews.firstDate || dashAddDays(m.last, -27)].sort().pop();
  const acc = {};
  const get = r => (acc[r] = acc[r] || { route: r, rev: 0, cnt: 0, profit: 0 });
  for (let x = from; x <= m.last; x = dashAddDays(x, 1)) {
    const s = m.salesByDate[x];
    if (s) Object.entries(s.routes || {}).forEach(([r, v]) => { const a = get(r); a.cnt += v.count; a.profit += v.profit; });
    const rv = m.revByDate[x];
    if (rv) Object.entries(rv.routes || {}).forEach(([r, v]) => { get(r).rev += v.total; });
  }
  const rows = DASH_ROUTE_ORDER.map(r => acc[r]).filter(a => a && (a.rev || a.cnt));
  Object.values(acc).forEach(a => { if (!DASH_ROUTE_ORDER.includes(a.route) && (a.rev || a.cnt)) rows.push(a); });
  if (!rows.length) return "";
  const maxP = Math.max(1, ...rows.map(a => a.profit));
  return `
    <section class="dash-card">
      <h3 class="dash-title">ルート別（${dashMd(from)}〜${dashMd(m.last)}）</h3>
      <div class="status-bar-chart">
        ${rows.map(a => `
          <div class="status-bar-row">
            <span class="status-bar-name">${escapeHtml(DASH_ROUTE_LABEL[a.route] || a.route)}</span>
            <div class="status-bar-track"><div class="status-bar-fill" style="width:${Math.round(a.profit / maxP * 100)}%"></div></div>
            <span class="status-bar-value">${dashYen(a.profit)}</span>
          </div>`).join("")}
      </div>
      <div class="rt-log-wrap dash-table">
        <table class="rt-log-table">
          <thead><tr><th>ルート</th><th>精査</th><th>仕入れ</th><th>仕入れ率</th><th>1個の利益</th></tr></thead>
          <tbody>
            ${rows.map(a => `
              <tr>
                <td>${escapeHtml(a.route)}</td>
                <td>${a.rev.toLocaleString()}</td>
                <td>${a.cnt}</td>
                <td>${a.rev ? dashPct(a.cnt / a.rev, 2) : "−"}</td>
                <td>${a.cnt ? dashYen(a.profit / a.cnt) : "−"}</td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>
      <p class="dash-sub">仕入れは売上管理シートのASINをAmacariの判定と突き合わせて振り分け。Amacariに判定が無いものは「Amacari外」。</p>
    </section>`;
}

// --- ⑦ 見直しの提案 ---
function dashProposalHtml(m) {
  const items = [];
  DASH_REVIEW_SCHEDULE.forEach(s => {
    const left = dashDiffDays(m.today, s.date);
    if (left <= 7) items.push({ title: `${dashMd(s.date)}の見直し予定${left > 0 ? `（あと${left}日）` : left === 0 ? "（今日）" : "（過ぎています）"}`, text: s.text });
  });

  // 却下理由の変化（直近7日 vs その前）
  // 2026-12-10：11/26に理由ボタンを作り直す前の名前を今の名前にまとめて比べる
  // （旧「開封・状態不良」が前の期間に残っていて「開封済み」が急増して見えていた）
  const REASON_ALIAS = { "開封・状態不良": "開封済み", "不一致": "型番違い", "状態悪い": "傷・使用感" };
  const mergeOld = o => { const r = {}; Object.keys(o || {}).forEach(k => { const n = REASON_ALIAS[k] || k; r[n] = (r[n] || 0) + o[k]; }); return r; };
  const rc0 = m.reviews.reasons || { recent: {}, prior: {} };
  const rc = { recent: mergeOld(rc0.recent), prior: mergeOld(rc0.prior) };
  const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
  const rT = sum(rc.recent), pT = sum(rc.prior);
  if (rT >= 30 && pT >= 30) {
    Object.keys(rc.recent).forEach(k => {
      const diff = rc.recent[k] / rT - (rc.prior[k] || 0) / pT;
      if (diff >= 0.08 && rc.recent[k] >= 10) {
        items.push({ title: `却下理由「${k}」が増えています（${dashPct((rc.prior[k] || 0) / pT, 0)} → ${dashPct(rc.recent[k] / rT, 0)}）`, text: DASH_REASON_HINT[k] || "この理由で落ちる商品を、収集やフィルタの段階で外せないか検討を" });
      }
    });
  }

  // 収集元：たくさん見たのに仕入れ対象ゼロ／当たりが多い
  const src = m.reviews.sources || [];
  // 2026-12-22：60→100枚。全体の当たりは約28枚に1枚なので、60枚で0は偶然でもよく起きる（約12%。100枚なら約3%）
  const zero = src.filter(s => s.reviewed >= 100 && s.targets === 0).slice(0, 5);
  if (zero.length) {
    items.push({ title: "巡回から外す候補（30日で100枚以上見て仕入れ対象0）", text: zero.map(s => `${s.source}（${s.reviewed}枚）`).join("、") });
  }
  const good = src.filter(s => s.reviewed >= 20 && s.targets / s.reviewed >= 0.05)
    .sort((a, b) => b.targets / b.reviewed - a.targets / a.reviewed).slice(0, 5);
  if (good.length) {
    items.push({ title: "当たりが多い収集元（巡回を増やす候補）", text: good.map(s => `${s.source}（${dashPct(s.targets / s.reviewed, 0)}・${s.reviewed}枚中${s.targets}）`).join("、") });
  }

  // 却下理由の内訳（直近7日）
  const top = Object.entries(rc.recent).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const maxR = Math.max(1, ...top.map(t => t[1]));
  const reasonChart = top.length ? `
    <h3 class="dash-title dash-title-gap">却下理由（直近7日・手動）</h3>
    <div class="status-bar-chart">
      ${top.map(([k, v]) => `
        <div class="status-bar-row">
          <span class="status-bar-name">${escapeHtml(k)}</span>
          <div class="status-bar-track"><div class="status-bar-fill" style="width:${Math.round(v / maxR * 100)}%"></div></div>
          <span class="status-bar-value">${v}<span class="status-bar-pct">（${Math.round(v / rT * 100)}%）</span></span>
        </div>`).join("")}
    </div>` : "";

  return `
    <section class="dash-card">
      <h3 class="dash-title">見直しの提案</h3>
      ${items.length ? `<ul class="dash-proposals">${items.map(it => `<li><div class="dash-todo-text">${escapeHtml(it.title)}</div><div class="dash-todo-sub">${escapeHtml(it.text)}</div></li>`).join("")}</ul>`
        : `<p class="dash-sub">今のところ大きな変化はありません。データが増えると提案が出ます。</p>`}
      ${reasonChart}
    </section>`;
}

// --- ⑧ 稼働チェック ---
function dashHealthHtml(m) {
  const rows = (m.d.health || []).map(h => {
    let ok, detail;
    if (h.key === "backlog") {
      ok = h.count <= h.warnCount;
      detail = `${h.count.toLocaleString()}件（${h.warnCount.toLocaleString()}件を超えたら警告）`;
    } else {
      ok = h.hours != null && h.hours <= h.warnHours;
      detail = h.last ? `${h.last.slice(5).replace("-", "/")}（${dashHours(h.hours)}）` : "記録なし";
    }
    return `
      <li class="dash-health-item ${ok ? "is-ok" : "is-warn"}">
        <span class="dash-todo-icon" aria-hidden="true">${ok ? "✓" : "⚠"}</span>
        <div>
          <div class="dash-todo-text">${escapeHtml(h.label)} <span class="dash-health-state">${ok ? "正常" : "要確認"}</span></div>
          <div class="dash-todo-sub">${escapeHtml(detail)}${h.note ? `・${escapeHtml(h.note)}` : ""}</div>
        </div>
      </li>`;
  });
  return `
    <section class="dash-card">
      <h3 class="dash-title">稼働チェック</h3>
      <ul class="dash-todo">${rows.join("") || '<li class="dash-sub">データがありません</li>'}</ul>
    </section>`;
}

// グラフのタップ／ホバーで、その棒・日の値をグラフ下の行に出す
function dashAttachTips(chart) {
  const tip = chart.querySelector(".dash-tip");
  if (!tip) return;
  const base = tip.textContent;
  let active = null;
  const show = target => {
    const el = target && target.closest && target.closest("[data-tip]");
    if (active) active.classList.remove("is-active");
    active = el;
    if (el) { el.classList.add("is-active"); tip.textContent = el.getAttribute("data-tip"); tip.classList.add("is-on"); }
    else { tip.textContent = base; tip.classList.remove("is-on"); }
  };
  chart.addEventListener("pointerdown", e => show(e.target));
  chart.addEventListener("pointermove", e => { if (e.pointerType === "mouse") show(e.target); });
  chart.addEventListener("pointerleave", e => { if (e.pointerType === "mouse") show(null); });
}

// ---------- 仕入候補バッジ（未購入の「仕入れ対象」件数） ----------
// 2026-11-08追加：実績タブを開かないと未購入のまま売れ残っている仕入れ対象に
// 気づけなかった（30日表示カットオフと合わさって忘れ去られる懸念）。タブを開く前から
// 件数が見えるようバッジ表示する。「購入済みにする」「結局買わなかった」等の明示的な
// アクションでカウントが減るだけで、日数による自動消滅はしない。

async function refreshPendingPurchaseBadge() {
  try {
    const data = await gasFetch("pendingPurchaseCount");
    const count = data.count || 0;
    const badge = document.getElementById("pending-purchase-badge");
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.classList.toggle("hidden", count === 0);
  } catch (e) {
    // バッジ更新失敗は致命的ではないので握りつぶす
  }
}

// 2026-11-28：ミニPCのRT・RRが3時間動いていなければ上部に赤い帯（メインPCの rt_watchdog.py が30分おきに判定）
function fmtMdHm(s) {
  const m = String(s || "").match(/^\d{4}-(\d\d)-(\d\d) (\d\d:\d\d)/);
  return m ? `${Number(m[1])}/${Number(m[2])} ${m[3]}` : "";
}
async function refreshRtAlert() {
  const el = document.getElementById("rt-alert");
  try {
    const s = await gasFetch("rtStatus");
    // 2026-12-04：フリマ監視（FR）が6時間検知なしでも同じ帯を出す（RT/RRとFRは別々に止まることがある）
    const lines = [];
    const hints = [];
    if (s && s.stalled) {
      lines.push(`⚠ ミニPCのRT・RRが止まっています（最後に動いたのは ${escapeHtml(fmtMdHm(s.last_move))}）`);
      hints.push("メルカリのタブを開き、RTのボタンで再開");
    }
    if (s && s.fr_stalled) {
      lines.push(`⚠ ミニPCのフリマ監視が止まっています（最後の検知 ${escapeHtml(fmtMdHm(s.fr_last))}）`);
      hints.push("フリマウォッチのタイムラインのタブと、フリマ監視サーバー（黒い画面）を確認");
    }
    // 2026-12-07：夜の自動リサーチ（メインPC）の巡回が途中で止まったまま（12/6 23:10にタブが置き換わり黙って停止）
    let arHint = "";
    if (s && s.ar_stalled && s.ar_group === "後処理") {
      // 2026-12-22：ARの後の入念調査・不一致再検証・ステータス集計が、回線待ちとやり直し2回でも失敗した
      lines.push(`⚠ 夜の自動リサーチの後処理が失敗しました（${escapeHtml(s.ar_done || "")}・${escapeHtml(fmtMdHm(s.ar_last))}）`);
      arHint = "回線が戻っていれば、Claudeに「入念調査を頼む」と伝えるか、メインPCの起動フォルダの「ヒット入念調査.bat」「ステータス集計.bat」を実行してください";
    } else if (s && s.ar_stalled) {
      lines.push(`⚠ 夜の自動リサーチの巡回が止まっています（${escapeHtml(s.ar_group || "")} ${escapeHtml(s.ar_done || "")}・最後に進んだのは ${escapeHtml(fmtMdHm(s.ar_last))}）`);
      arHint = "メインPCのメルカリのタブでクローラーリサーチを押し直してください";
    }
    if (lines.length) {
      const tips = [];
      if (hints.length) tips.push(`ミニPCのChromeで${hints.join("・")}してください`);
      if (arHint) tips.push(arHint);
      el.innerHTML = lines.join("<br>")
        + `<small>${tips.join("／")}（確認 ${escapeHtml(fmtMdHm(s.checked_at))}）</small>`;
      el.classList.remove("hidden");
    } else {
      el.classList.add("hidden");
    }
  } catch (e) {
    // 見張りの表示は補助なので、失敗しても何もしない
  }
}
setInterval(refreshRtAlert, 15 * 60 * 1000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshRtAlert(); });

// 2026-12-03：ヤフーフリマの出品ページから戻ると画面が少し拡大されたままになる（iPhoneのSafari。メルカリ・ラクマでは起きない）。
// 戻ったとき（前の画面の保存から復元＝pageshow の persisted）に、表示倍率の上限を一瞬1倍にして等倍へ戻す。
function resetPageZoom() {
  const meta = document.querySelector('meta[name="viewport"]');
  if (!meta) return;
  const orig = meta.getAttribute("content");
  if (/maximum-scale/.test(orig)) return;
  meta.setAttribute("content", `${orig}, maximum-scale=1`);
  setTimeout(() => meta.setAttribute("content", orig), 400);
}
window.addEventListener("pageshow", e => { if (e.persisted) resetPageZoom(); });

// 2026-12-03：PC（マウス操作）では外部リンクを裏の新しいタブで開き、Amacariの画面に留まる。
// ユーザーの依頼「PCで操作するのでリンクは別タブ・非アクティブで開きたい」。
// Ctrl（MacはCmd）付きクリックを作って渡すとChromeは背面タブで開く。iPhoneは今までどおり同じタブ。
const IS_DESKTOP_POINTER = !!(window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)").matches);
if (IS_DESKTOP_POINTER) {
  document.addEventListener("click", e => {
    // Tampermonkey「Amacari リンクを裏タブで開く」が入っていれば、そちらが先に開いて defaultPrevented になる
    // （ページ側のこの方法だとChromeでは手前に来てしまうため、こちらは別タブで開くだけの予備）
    if (e.defaultPrevented || !e.isTrusted || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest && e.target.closest("a[href]");
    if (!a) return;
    let url;
    try { url = new URL(a.href, location.href); } catch (_) { return; }
    if (!/^https?:$/.test(url.protocol) || url.origin === location.origin) return;
    e.preventDefault();
    const isMac = /Mac/i.test(navigator.platform || "");
    const tmp = document.createElement("a");
    tmp.href = url.href;
    tmp.rel = "noopener";
    tmp.style.display = "none";
    document.body.appendChild(tmp);
    tmp.dispatchEvent(new MouseEvent("click", { bubbles: false, cancelable: true, view: window, ctrlKey: !isMac, metaKey: isMac }));
    tmp.remove();
  }, true);
}

// ---------- 起動 ----------

if ("serviceWorker" in navigator) {
  // PWAとして必要最小限：オフラインキャッシュは行わずホーム画面追加対応のみ
}

// 2026-12-24：起動時は全部タブ（AR・RT・FRをまとめて読む）
loadAll();
refreshPendingPurchaseBadge();
refreshRtAlert();
// 2026-12-26：「薄利・速い」の帯に出す実績（答え合わせ）を裏で読む。12時間に1回まで
setTimeout(refreshRankReviewStats, 8000);
