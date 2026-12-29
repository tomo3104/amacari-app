// ==UserScript==
// @name         フリマウォッチ タイムライン 検知ロガー
// @namespace    http://tampermonkey.net/
// @version      3.17
// @description  商品ページ・公式商品ページを別タブで開く＆モノトレーサーボタン追加＆マッチした行をASIN・型番・実利益率付きでローカルサーバーに無条件でログ記録＆1時間ごとに自動リロード＆登録元タグ(プレミアム/既存リピート/通常)をmemoから抽出して送信(2026-11-12・アカウント統合対応)＆商品カテゴリ(categoryName1/2/3)も送信(2026-11-13・ガンプラ/トレカ等の誤マッチ判定精度向上)＆停止検知用ハートビート送信(2026-11-17)＆出品ごとに記録(2026-12-17)
// @match        https://www.furimawatch.net/*
// @grant        none
// @updateURL    https://raw.githubusercontent.com/tomo3104/amacari-app/main/userscripts/furimawatch_highlight.user.js
// @downloadURL  https://raw.githubusercontent.com/tomo3104/amacari-app/main/userscripts/furimawatch_highlight.user.js
// ==/UserScript==

// 2026-11-04：v2.7まではここで実利益率を再計算し15%以上・差益500円以上だけを
// ログ・ハイライトする「追加フィルター」として動いていた。その前提は「登録pmaxが
// 純粋な損益分岐点で、利益率はこのスクリプト側だけでチェックする」ことだった。
// 今はフリマウォッチへの登録pmax自体にランク帯別必要利益率を先引きしてある
// （export_frima.py・サルベージ登録CSV共通）ため、フリマウォッチ本体のpmin〜pmax
// マッチに引っかかった時点で既に必要利益率はクリア済みになっている。この状態で
// 旧式のまま「limitPrice(=登録pmax)との差額」で利益率を再計算すると、先引き済みの
// 分だけ実際より低く出てしまい、本来ログすべき行が漏れる（二重要求になる）。
// そのため「マッチするか」のフィルターとしては使わず無条件でログするよう変更した。
//
// 2026-11-07追加：ただし表示用の実利益率自体は出せる。登録CSVのmemo欄
// （export_frima.py/サルベージCSV共通）には「Amazon:○○円」と、利益率を引く前の
// 純粋な損益分岐点「損益分岐点:○○円」が両方埋め込まれているため、
// tr.query.memoから読み取って (損益分岐点-フリマ価格)÷Amazon価格×100 で
// 正しく（二重引きにならずに）実利益率を再計算し、profitRateとして送る。
//
// 2026-11-08追加：furimaNotifiedCache（itemid→価格のlocalStorageキャッシュ、送信済み
// 判定用）に有効期限・削除の仕組みが無く、無人運用で1日200件超検知するこの環境では
// 無期限に肥大化し続けていた。ミニノート側でChromeのストレージ容量不足（Tampermonkey
// の拡張機能ストレージ警告）が発生したため、各エントリに記録時刻を持たせ、
// 読み込み時に7日以上前のエントリを間引くよう変更した（値の形式が数値→{p,t}に変更）。
//
// 2026-12-17修正（v3.6）：商品の番号として送っていた tr.watchid は「登録（アラート）の番号」だった。
// 受け側（furima-tools/server.py）は同じ番号の2件目以降を新しいカードにしないため、1つの型番につき
// 最初の1出品しかAmacariに出ていなかった。→「出品URLのID_ASIN」を送る（makeItemKey）。
// カードが増えるので、規格名・汎用語の型番と「型番の直後が 用・対応」の出品は送らない（isNoise）。
(function () {
    'use strict';

    const SERVER_URL = 'http://localhost:8768/furima-hit';
    const HEARTBEAT_URL = 'http://localhost:8768/furima-heartbeat';
    const LS_KEY = 'furimaNotifiedCache';
    const LS_ACCOUNT_KEY = 'frimaAccount';
    const LS_HEARTBEAT_SENT_KEY = 'furimaHeartbeatSentAt';
    const HEARTBEAT_MIN_INTERVAL_MS = 5 * 60 * 1000; // 5分
    const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7日

    function getAccount() {
        return localStorage.getItem(LS_ACCOUNT_KEY) || null;
    }

    function promptAccount() {
        let account = '';
        while (!['A', 'B', 'C'].includes(account)) {
            const input = prompt('フリマウォッチアカウントを設定してください (A, B or C):');
            if (input === null) { account = 'unknown'; break; }
            account = input.trim().toUpperCase();
        }
        localStorage.setItem(LS_ACCOUNT_KEY, account);
        return account;
    }

    function addAccountButton() {
        const btn = document.createElement('button');
        const update = () => { btn.textContent = 'アカウント: ' + (getAccount() || '未設定'); };
        update();
        btn.style.cssText = 'position:fixed;bottom:50px;right:10px;z-index:9999;padding:6px 12px;background:#1976d2;color:white;border:none;border-radius:4px;cursor:pointer;font-size:12px;';
        btn.onclick = () => { localStorage.removeItem(LS_ACCOUNT_KEY); promptAccount(); update(); };
        document.body.appendChild(btn);
    }

    function getNotifiedCache() {
        let cache;
        try { cache = JSON.parse(localStorage.getItem(LS_KEY) || '{}'); } catch (e) { return {}; }
        const now = Date.now();
        let pruned = false;
        for (const itemid in cache) {
            const entry = cache[itemid];
            // 旧形式（値が数値=価格そのまま）は記録時刻が無いため、一律で期限切れ扱いにして間引く
            if (typeof entry !== 'object' || !entry.t || now - entry.t > CACHE_TTL_MS) {
                delete cache[itemid];
                pruned = true;
            }
        }
        if (pruned) setNotifiedCache(cache);
        return cache;
    }
    function setNotifiedCache(cache) {
        try { localStorage.setItem(LS_KEY, JSON.stringify(cache)); } catch (e) { /* noop */ }
    }

    // 規格名・汎用語で、別物ばかり拾う型番（cleanup_list.py の型番ルールに当たる登録＋却下「型番の偶然一致」等）。
    // フリマウォッチ側の登録は残っているので、ここで止める。仕入れ実績のある型番は入れない。
    // 2026-12-18追加（v3.7）：PSA10（ポケカのオリパ）・LC3117（互換インク）・MINI8（チェキ）・SAKURA2026（スタバのボトル）
    // 2026-12-22追加（v3.11）：WATCH5（時計バンド）・PRO.2（園芸用品）
    // 2026-12-23追加（v3.12）：UA53BT（ユニオンアリーナのカード）
    // 2026-12-24追加（v3.13）：JB64・JB74で始まる型番（ジムニーの車種名。JB64/74・JB64W/74W 等。下の isNoise で前方一致）
    // 2026-12-28追加（v3.15）：車・バイクの型式、服のサイズ、容量表記と、別物ばかりに当たっていた型番の計11件（仕入れ実績なし）
    // 2026-12-20追加（v3.9）：型番通報の13型番（アイドルグループ名・靴・バイク・ドラマの巻表記など。仕入れ実績なし）
    const NOISE_MODELS = new Set(`
        7COLORS 9124B A1306 AK-69 AL-300 ATK68 BD-RXL100GB BK1179 BLUETOOTH2.0 BLUETOOTH4.0 BLUETOOTH5.49
        BT2301 CD732 EFA10EL EFA13EL EFA22EL EFA25EL22 EFD12ED EFD12EL EFD12EN EFD15ED11E EFD15ED11EE17
        EFD15EL11EE17 EFD15EL12 EFD15EL12E EFD15EL12E17 EFD15EN12 EFD21EL EFD21EN EFD23EL EFD25EL20E
        EFD25EL20H EFD25EN20H EFG15EL11E EFG25EL19H FCL30EX-N/28 FCL30EXD FCL32N/30 FCL32W/30 FDL13EX-L
        FDL13EX-N FDL13EXDF3 FDL13EXLF3 FDL13EXN FDL18EX FDL18EX-L FDL18EX-N FDL18EXLF3 FDL27EX FDL27EX-D
        FDL27EXDF3 FDL27EXL FDL27EXNF3 FHC20ENW/2 FHC27EL/2 FHC27ENW/2 FHC34ECW/2 FHC34ELH FHD100ECWH
        FHD100ECWL FHD100EL FHD100ELL FHD100ELLF3 FHD100ENWH FHD40ECWH FHD40ECWL FHD40EL FHD40ELH FHD40ELL
        FHD40ELW FHD40ENW FHD40ENWH FHD70ECW FHD70ECWH FHD70ELH FHD70ELL FHD70ELW FHD70ENWH FHD85ECWH
        FHD85ELH FHD85ELL FHD85ELW FHD85ENWH FHF24SELF3 FHF24SENF3 FHF24SEW FHF32EX-D-H FHF32EX-L-H FHF32EXD
        FHF32EXN FHF32EXNH FHF54SELF3 FHF54SEN FHP105EWW FHP23ELF3 FHP23ENF3 FHP23EWF3 FHP32EN FHP45EL
        FHP45ELF3 FHP45EWF3 FHP45EWWF3 FHT16EX-N FHT16EXLF3 FHT16EXNF3 FHT24EX-L FHT24EX-LF3 FHT24EXLF3
        FHT24EXN FHT32EX-L FHT32EX-LF3 FHT32EX-N FHT32EX-WW FHT32EXWWF3 FHT42EXL FHT42EXLF3 FHT42EXN
        FHT42EXNF3 FHT42EXW FHT42EXWF3 FHT42EXWWF3 FL10SS FL15SS FL20SBL FL20SBLKF3 FL20SS-ENW FL20SS-N/18
        FL20SS.D/18 FL20SSECW18H2KF FL20SSECW18HF3 FL20SSECW18X2K FL20SSECW18X2KF FL20SSECW18XF22K
        FL20SSEL18HF32K FL20SSEL18MCF32K FL20SSENW18H2KF FL20SSENW18HF2 FL20SSEXD18LF32T FL30SBL FL30SD
        FL30SEX-DF3 FL30W FL32S FL32SD FL32SN FL32SPO FL32SW.25 FL40SEX-L-HG FL40SN-SDL FL40SS
        FL40SS.EX-N/37 FL40SSECW37 FL40SSECW37F3 FL40SSECW37F32K FL40SSENW37F3 FL40SSENW37H FL40SSENW37HF3
        FL40SSN37 FL40SSN37R FL40SSW37 FL40SVI FLR40S-EX-LM-H FLR40SEDMX36HF32K FLR40SENMX36HF32K
        FLR40SN/M-X FLR40SNM36 FLR40SS FLR40SSE FLR40SW/M FLR40SWMX36 FML13EX-L FML13EX-NF3 FML18EX
        FML18EXDF3 FML18EXNF3 FML27EXDF3 FML27EXLF3 FML27EXNF3 FML36EX-L FML36EX-N FML36EXN FML55EXNF3
        FPL13EX-L FPL13EXLF3 FPL18EXLF3 FPL27EX-D FPL27EX-N FPL27EXLF3 FPL27EXN FPL28EX-D FPL28EXLF3
        FPL28EXNF3 FPL36EX FPL36EX-N FPL36EXDF3 FPL36EXLF3 FPL36EXN FPL36EXNF3 FPL55EXDF3 FPL55EXLF3
        FPL55EXN FPL55EXNF3 FWL13EX-L FWL18EX-L FWL18EX-N FWL27EX-L FWL27EX-N FWL27EXL FWL36EX-N HF1000X
        HF200X HF250X HF300X HF400X HF40X HF700X INFINITY16 LDA1N-H LDA3L-G LDA6D-G-E17 LDG12D-G LDG12L-G
        LDG1N-H-E17 LDG3L LDG6N-G LDG8L-G LDT1L-H-E12 LDT1N-H-E12 LDT6D-G-E17 LDT7D-G LDT7L-G LS330 MF2-DD
        MF2-HD MK-1000 NT130 PC-9821 PD140W PD67W R100RS RIDE2 SDV11-030 SE44J SP-06 THF22R THF29R TT-02B
        TYPE6 UHF20 WINDOWS10PRO Z0228
        PSA10 LC3117 MINI8 SAKURA2026
        SK8-HI PILOT2 VF-1 TE1000 RZV500R KO1KEYZ AND2BLE CAFE500 50THANNIVERSARY ULTRA4 10MINUTES DVD-BOX1 DVD-SET3
        160M JF2024 S1002
        WATCH5 PRO.2
        UA53BT
        DA64W DA18V ZR400C 170M UV100 MO640MB MG10 CX-80 PN-33 BT-01 LS2000
        DELUXE5 LED100W FES.2025
    `.trim().split(/\s+/));

    function isNoise(model, name) {
        const m = (model || '').trim().toUpperCase();
        if (!m) return false;
        if (NOISE_MODELS.has(m)) return true;
        if (/^JB[67]4/.test(m)) return true;  // ジムニーの車種名（v3.13）
        if (/^(US|UK|EU)\d{1,2}\.\d$/.test(m)) return true;  // 靴のサイズ表記 US10.5・EU41.0 等（v3.14）
        // メモリーカードの速度規格 UHS-ICLASS10・CLASS10 等（v3.16・2026-12-29）
        if (/^(UHS[\s-]?(I{1,3}|[1-3])?[\s-]?)?CLASS\s?\d{1,2}$|^UHS[\s-]?(I{1,3}|[1-3]|\d+GB)$/.test(m)) return true;
        // 「EPS-23ES用」「CN-R330D 対応 バックカメラ」＝その型番で使う別の商品。
        // 「型番 未使用」の「用」を拾わないよう、型番の直後だけを見る。
        const n = (name || '').normalize('NFKC').toUpperCase();
        const esc = m.normalize('NFKC').replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
        return new RegExp(esc + '\\s*(用|対応)').test(n);
    }

    // 出品ごとの番号。同じ出品が違うASINの登録にも当たることがあるので、ASINも付ける。
    function makeItemKey(tr, asin, model) {
        const path = String(tr.item.itemUrl || '').split(/[?#]/)[0].replace(/\/+$/, '');
        const m = path.match(/\/item\/([A-Za-z0-9]+)/);
        const id = (m && m[1]) || path.split('/').pop() || tr.item.itemid || tr.item.iid || tr.watchid;
        return id ? id + '_' + (asin || model || '') : '';
    }

    const inFlight = new Set(); // 送信中（画面の変化のたびに走査するため、同じ出品を重ねて送らない）

    // ========== マッチした行を無条件でローカルサーバーへログ記録 ==========
    function sendHit(row, frimPrice, limitPrice) {
        try {
            const scope = angular.element(row).scope();
            const tr = scope && scope.timelineRow;
            if (!tr || !tr.item) return;

            const querySource = (tr.query && (tr.query.name || tr.query.memo)) || '';
            const asinMatch = querySource.match(/\bB0[A-Z0-9]{8}\b/) || querySource.match(/\b[A-Z0-9]{10}\b/);
            // 2026-09-16追加：登録時のアラート名は「型番 ASIN pmax」の空白区切り形式
            // （export_frima.pyのmake_premium_row参照）のため、先頭トークンが型番になる。
            const model = (querySource.trim().split(/\s+/)[0]) || '';
            if (isNoise(model, tr.item.name)) return;

            const itemid = makeItemKey(tr, asinMatch ? asinMatch[0] : '', model);
            if (!itemid || inFlight.has(itemid)) return;
            const cache = getNotifiedCache();
            if (cache[itemid] && cache[itemid].p === frimPrice) return; // このブラウザでは価格変化なし→送信スキップ（サーバー側でも最終判定する）
            // v3.5以前に登録の番号で送った分（同じ値段）は送信済みとして引き継ぐ＝切り替え直後に同じカードを2枚作らない
            const old = !cache[itemid] && tr.watchid && cache[tr.watchid];
            if (old && old.p === frimPrice) {
                cache[itemid] = old;
                delete cache[tr.watchid];
                setNotifiedCache(cache);
                return;
            }

            // 2026-11-07追加：登録CSVのmemo欄（export_frima.py/サルベージCSV共通）には
            // 「Amazon:○○円」と、必要利益率を引く前の純粋な損益分岐点「損益分岐点:○○円」が
            // 両方埋め込まれている。name優先のquerySourceとは別にmemoそのものを読み、
            // (損益分岐点-フリマ価格)÷Amazon価格×100で実利益率を再計算する
            // （limitPrice=登録pmaxは利益率が先引き済みのため、これを損益分岐点として使うと
            // 二重引きになる・2026-11-04にそれが原因でフィルター自体を廃止した経緯がある）。
            const memoText = (tr.query && tr.query.memo) || '';
            const amazonMatch = memoText.match(/Amazon:([\d,]+)円/);
            const breakevenMatch = memoText.match(/損益分岐点:([\d,]+)円/);
            const amazonPrice = amazonMatch ? parseInt(amazonMatch[1].replace(/,/g, ''), 10) : null;
            const breakeven = breakevenMatch ? parseInt(breakevenMatch[1].replace(/,/g, ''), 10) : null;
            const profitRate = (amazonPrice && breakeven != null)
                ? Math.round(((breakeven - frimPrice) / amazonPrice * 100) * 10) / 10
                : 0; // memoが読めない古い登録分等は0（フィルターには使わないので実害なし）

            // 2026-11-12追加：複数アカウント（プレミアム用・リピート用）を1つに統合するにあたり、
            // どの登録元（プレミアム／既存リピート／通常）かが分からなくなる問題への対策。
            // memo末尾の括弧タグ（export_frima.py/サルベージCSV共通で既に付けている
            // 「(プレミアム)」「(既存リピート)」等）をそのまま読み取って送る。
            const sourceMatch = memoText.match(/\(([^()]+)\)\s*$/);
            const source = sourceMatch ? sourceMatch[1] : '';

            // 2026-11-13追加：ガンプラ・トレカ等への型番誤マッチ（「別物」判定の最多理由）を
            // 商品名のキーワード一致より確実に検出するため、出品者が選んだ正式なカテゴリ情報
            // （tr.item.categoryName1/2/3）も送る。言い回しが違っても「カテゴリ＝おもちゃ」
            // であれば機械的に判定できる（server.py側のCATEGORY_EXCLUDE_TERMS参照）。
            const payload = {
                itemid:      itemid,
                name:        tr.item.name,
                price:       frimPrice,
                limitPrice:  limitPrice,
                profitRate:  profitRate,
                amazonPrice: amazonPrice,
                itemUrl:     tr.item.itemUrl,
                imageUrl:    (tr.item.imageUrls && tr.item.imageUrls[0]) || '',
                service:     tr.item.service || '',
                asin:        asinMatch ? asinMatch[0] : '',
                account:     getAccount() || 'unknown',
                model:       model,
                source:      source,
                category1:   tr.item.categoryName1 || '',
                category2:   tr.item.categoryName2 || '',
                category3:   tr.item.categoryName3 || '',
            };

            inFlight.add(itemid);
            fetch(SERVER_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            }).then(res => {
                if (!res.ok) throw new Error('HTTP ' + res.status); // 書けていないので送信済みにしない
                const latest = getNotifiedCache(); // 同時に送った他の出品の記録を消さないよう読み直す
                latest[itemid] = { p: frimPrice, t: Date.now() };
                setNotifiedCache(latest);
                inFlight.delete(itemid);
            }).catch(() => {
                // サーバー未起動・書き込み失敗：1分あけて、次の走査（遅くとも1時間ごとの再読込）で送り直す
                setTimeout(() => inFlight.delete(itemid), 60 * 1000);
            });
        } catch (err) {
            console.error('フリマ通知送信エラー:', err);
        }
    }

    // ========== タイムラインのマッチ行を走査してログ送信 ==========
    function scanAndLog() {
        const rows = document.querySelectorAll('table tr');

        rows.forEach(row => {
            const cells = row.querySelectorAll('td');
            if (cells.length < 4) return;

            const productCell = cells[2];
            const alertCell = cells[3];
            if (!productCell || !alertCell) return;

            const productText = productCell.innerText;
            const priceMatch = productText.match(/^([\d,]+)\s*円/);
            if (!priceMatch) return;
            const frimPrice = parseInt(priceMatch[1].replace(/,/g, ''), 10);

            const alertText = alertCell.innerText.trim();
            const cleaned = alertText.replace(/編集|削除|商品ページ|公式商品ページ/g, '').trim();
            const limitMatch = cleaned.match(/(\d+)\s*$/);
            if (!limitMatch) return;
            const limitPrice = parseInt(limitMatch[1], 10);

            if (limitPrice <= 0) return;

            sendHit(row, frimPrice, limitPrice);
        });
    }

    // ========== 商品ページ・公式商品ページを別タブで開く ==========
    function fixButtons() {
        document.querySelectorAll('button').forEach(btn => {
            const text = btn.innerText.trim();
            if (!['商品ページ', '公式商品ページ'].includes(text)) return;
            if (btn.dataset.newTabFixed) return;

            btn.dataset.newTabFixed = 'true';
            btn.addEventListener('click', function (e) {
                e.stopImmediatePropagation();
                e.preventDefault();

                try {
                    const scope = angular.element(btn).scope();
                    const url = scope.timelineRow.item.itemUrl;
                    if (url) {
                        window.open(url, '_blank', 'noopener,noreferrer');
                    } else {
                        alert('URLが取得できませんでした');
                    }
                } catch (err) {
                    console.error('別タブ展開エラー:', err);
                }
            }, true);
        });
    }

    // ========== モノトレーサーボタン追加 ==========
    function addMonoTracerButtons() {
        document.querySelectorAll('button').forEach(btn => {
            const text = btn.innerText.trim();
            if (text !== '商品ページ') return;
            if (btn.dataset.monoTracerAdded) return;

            try {
                const scope = angular.element(btn).scope();
                const query = scope.timelineRow.query;
                const source = (query && (query.name || query.memo)) || '';
                const asinMatch = source.match(/\bB0[A-Z0-9]{8}\b/) || source.match(/\b[A-Z0-9]{10}\b/);
                if (!asinMatch) {
                    btn.dataset.monoTracerAdded = 'true'; // ASINなしは以後スキップ
                    return;
                }
                const asin = asinMatch[0];

                btn.dataset.monoTracerAdded = 'true';

                const monoBtn = document.createElement('a');
                monoBtn.innerText = 'モノトレ';
                monoBtn.href = 'https://mono-tracer.com/#/product/' + asin;
                monoBtn.target = '_blank';
                monoBtn.rel = 'noreferrer';
                monoBtn.style.cssText = btn.style.cssText || '';
                monoBtn.style.marginLeft = '4px';
                monoBtn.style.display = 'inline-block';
                monoBtn.style.textDecoration = 'none';

                btn.insertAdjacentElement('afterend', monoBtn);
            } catch (err) {
                console.error('モノトレボタン追加エラー:', err);
            }
        });
    }

    // 2026-11-17追加：タイムラインAPIと実際の記録を突き合わせたところ、1時間ごとの
    // 自動リロード(location.reload())がPCのスリープ等で時々止まり、気づかれないまま
    // 新着が取りこぼされていることが判明した。このページが生きて動いている証として
    // 一定間隔でローカルサーバーにハートビートを送る。サーバー側はブラウザが固まっても
    // 影響されない別プロセスなので、途絶えを検知してDiscordで警告できる。
    function sendHeartbeat() {
        try {
            const lastSent = parseInt(localStorage.getItem(LS_HEARTBEAT_SENT_KEY) || '0', 10);
            if (Date.now() - lastSent < HEARTBEAT_MIN_INTERVAL_MS) return;
            fetch(HEARTBEAT_URL, { method: 'POST' })
                .then(() => localStorage.setItem(LS_HEARTBEAT_SENT_KEY, String(Date.now())))
                .catch(() => { /* ローカルサーバー未起動時は無視 */ });
        } catch (err) { /* noop */ }
    }

    function run() {
        scanAndLog();
        fixButtons();
        addMonoTracerButtons();
        sendHeartbeat();
    }

    // フリマウォッチは手動更新（メニューの更新ボタン／ブラウザの再読込）でしか
    // タイムラインが更新されないため、無人運用時は定期的にページ自体をリロードする
    const AUTO_RELOAD_INTERVAL_MS = 60 * 60 * 1000; // 1時間

    function init() {
        if (!getAccount()) promptAccount();
        addAccountButton();
        setTimeout(run, 1500);

        document.addEventListener('click', (e) => {
            if (e.target && e.target.tagName === 'BUTTON') {
                setTimeout(run, 1500);
            }
        });

        const observer = new MutationObserver(() => {
            setTimeout(run, 500);
        });
        observer.observe(document.body, { childList: true, subtree: true });

        // 2026-12-18 v3.8：1時間後のsetTimeoutを1回仕掛けるだけだと、それが飛んだとき
        // （12/18朝、タイムラインは表示されたまま06:37〜11:13にリロードが起きなかった）
        // 手で再読込するまで止まったままになる。1分おきに「読み込みから1時間たったか」を
        // 時計で確かめ、止められていたタイマーが動き出した時点ですぐリロードする。
        const loadedAt = Date.now();
        setInterval(() => {
            if (Date.now() - loadedAt >= AUTO_RELOAD_INTERVAL_MS) location.reload();
        }, 60 * 1000);
        setTimeout(() => location.reload(), AUTO_RELOAD_INTERVAL_MS);
    }

    // Firefoxではloadイベントがスクリプト注入より先に発火する場合があるため
    // readyStateで判定して即時実行にフォールバックする
    if (document.readyState === 'complete') {
        init();
    } else {
        window.addEventListener('load', init);
    }

    window.addEventListener('hashchange', () => {
        setTimeout(run, 1500);
    });
})();
