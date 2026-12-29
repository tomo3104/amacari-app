// ==UserScript==
// @name         Mercari ASIN Checker
// @namespace    http://tampermonkey.net/
// @version      4.1
// @description  メルカリ検索結果をASINリストと照合して仕入れ候補を表示（クローラーリサーチのグループ選択をチェックボックスで複数選択可能に・自動起動(auto_research)完了後に発掘リサーチ(start_desc)へ自動チェーン追加・エラー終了ルートでもチェーンするよう修正・クロール深度分析用にmaker/_pageを送信するよう追加・STATIC_MANUFACTURERSに新規開拓9社を追加・他スクリプトと共有の左下ボタンスタックに統合しUIの乱立を解消・ページ深度ログ分析の結果クロール上限を20→8ページに削減・メルカリ/ヤフーフリマ分離後の再分析でメーカーとカテゴリ横断クロールの傾向差が判明したためグループ別にページ深度を分離(メーカー4ページ・カテゴリ20ページ)・2026-09-07：STATIC_MANUFACTURERS/STATIC_CATEGORIES(手動追記が必要なため実測でmanufacturersシート286件に対し144件まで乖離していたと判明)を、サーバーの/get-manufacturersからの動的取得に変更（サーバー未起動時は従来の固定配列にフォールバック）、カテゴリ判定はシートのgroup表記に頼らずURL構造(category_idありbrand_id無し)で機械的に行うよう変更・2026-09-09：未開封フィルター使用時にhitsシートへ[未開封]タグを付与するよう追加（通常/未開封の実行結果を後から正確に区別するため）・2026-09-10：グループ「TEST」（ヒット条件実験用）はページ深度を8ページに設定・2026-10-11：ヒット数急増の原因（新着出品の多寡）を毎回自動追跡できるよう、商品データに出品日時(created)を追加してサーバーへ送信するよう変更・2026-10-15：318社中238社で早期終了していたのに気づけなかった件の対応として実処理件数/終了理由を完了報告に含めるよう修正、さらにテンプレート再取得ループの無限リトライ防止とサーバー停止時に無照合のまま「完了」扱いされてしまう不具合を修正・同日追加：早期終了の自動復旧手段が無く10/7・10/14で実際に欠損が発生したと判明したため、自動実行時のみ早期終了を検知して10秒後に続きから1回だけ自動リトライする仕組みを追加・同日さらに追加：テンプレート再取得が「10秒待って1回だけ確認」の固定待機だったため新タブの読み込みがわずかに遅れただけで失敗と誤判定されるケースがあったため、1秒おきに最大20秒までポーリングする方式に変更・2026-10-16：芋づる（Amazon Seller ASIN Scraper）がASINをlist.jsonに登録するだけで終わり「今メルカリに出ているか」が次のAR/RT巡回まで分からなかったため、?instant_check=1&keyword=型番で開かれた時に即座に1回だけチェックして結果を画面に表示する仕組みを追加・同日さらに追加：クリック不要の全自動化のため?instant_check_queue=型番1,型番2,...（カンマ区切り）にも対応し、1タブ内で順番に全部チェックできるようにした・同日さらに追加：実機で7件中7件が「HTTP 401」で失敗する事故を確認。runBatchFetch()にある「テンプレート失効検知→削除→再取得→リトライ」が即時チェックには無く、一度失効すると以降全件が失敗し続けていたため、同じ回復ロジックを追加・2026-10-18：/get-manufacturers取得失敗時に古いSTATIC_MANUFACTURERS/STATIC_CATEGORIES（手動更新前提の固定配列）へ黙ってフォールバックする仕様を廃止。10/18夜、PC放置後のコールドスタートでフォールバックが発動し、326社の現行リストでなく274社の古いリストで一晩分のARが気づかれず実行されていたと判明したため。取得失敗は一定時間リトライした上で、ダメなら古いデータは使わず明確に中断するよう変更・2026-11-09：リピート検索(高速・実験)にテンプレート失効時の自動再取得を追加（安定版には11/8に入っていたが高速版は漏れており、約1時間おきにHTTP 401で「バッチ全滅3回連続」即中断していた）
// @match        https://jp.mercari.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        unsafeWindow
// @connect      localhost
// @connect      jp.mercari.com
// @noframes
// @updateURL    https://raw.githubusercontent.com/tomo3104/amacari-app/main/userscripts/mercari_asin_checker.user.js
// @downloadURL  https://raw.githubusercontent.com/tomo3104/amacari-app/main/userscripts/mercari_asin_checker.user.js
// ==/UserScript==

(function () {
    'use strict';

    const SERVER_URL   = 'http://localhost:8766/check-mercari';

    // ===== 生死確認（ブラウザ側・実ログイン済みセッション）2026-08-22 =====
    // Python側でChromeの実行中Cookieを読む方式は管理者権限が必要で無人実行の夜間
    // 自動化と相性が悪く断念した（asin-tools/mercari_cookies.py参照）。代わりに、
    // ヒット確定直後にこのブラウザ自身（既にログイン済み）でページを開いて生死確認し、
    // 死んでいれば/mark-deadでサーバーに通知して該当行を自動却下させる。
    // fire-and-forgetの非同期チェックなので、クローラーの応答速度には影響しない。
    const _origGMXHR = GM_xmlhttpRequest;
    // 2026-08-22実機検証で判明：
    // ・「商品が見つかりません」等の文言はページ全体のJSバンドルに汎用的に埋め込まれて
    //   おり、生きているページでも100%ヒットする＝判定材料として使えない（廃止）
    // ・__NEXT_DATA__はメルカリの現行フロントエンドにはもう存在しない（廃止）
    // ・本物の削除済みページはHTTPステータスが本物の404で、かつ<html id="__next_error__">
    //   というNext.jsのエラーページ専用マーカーが付く。これが唯一信頼できる判定材料。
    function _isDeadHtml(status, html) {
        return status === 404 || html.includes('id="__next_error__"');
    }

    function _checkAndMarkDead(mercariUrl) {
        if (!mercariUrl) return;
        // 同一オリジン(jp.mercari.com)への通常のfetchなら、このブラウザの
        // ログインCookieが確実に付与される。
        fetch(mercariUrl, { credentials: 'include' })
            .then(res => res.text().then(html => ({ status: res.status, html })))
            .then(({ status, html }) => {
                const isDead = _isDeadHtml(status, html);
                console.log(`[生死確認] ${mercariUrl} status=${status} dead=${isDead}`);
                if (!isDead) return;
                _origGMXHR({
                    method: 'POST',
                    url: 'http://localhost:8766/mark-dead',
                    headers: { 'Content-Type': 'application/json' },
                    data: JSON.stringify({ mercari_url: mercariUrl }),
                    onload: () => {},
                    onerror: () => {},
                });
            })
            .catch(() => {}); // ネットワーク一時失敗等は安全側（生きている扱い）に倒して何もしない
    }

    // /check-mercariへのPOST呼び出しは複数箇所にあるため、GM_xmlhttpRequest自体を
    // ラップして一箇所で横断的にフックする（各呼び出し元は変更不要）。
    GM_xmlhttpRequest = function (opts) {
        if (opts && opts.method === 'POST' && typeof opts.url === 'string' && opts.url.includes('/check-mercari')) {
            const origOnload = opts.onload;
            opts = Object.assign({}, opts, {
                onload: function (res) {
                    try {
                        const result = JSON.parse(res.responseText);
                        (result.matches || []).forEach(m => _checkAndMarkDead(m.mercari_url));
                    } catch (e) {}
                    if (origOnload) origOnload(res);
                }
            });
        }
        return _origGMXHR(opts);
    };

    // メルカリ検索条件（クローラーリサーチ用）
    const BATCH_CONDITIONS = 'status=on_sale&item_condition_id=1&shipping_payer_id=2';

    // カテゴリ検索URL一覧（1周目: CAT 1000-10000円 / 2周目: CAT2 10001-20000円）
    const BASE_CAT  = 'item_condition_id=1&shipping_payer_id=2&price_min=1000&price_max=10000&sort=created_time&order=desc';
    const BASE_CAT2 = 'item_condition_id=1&shipping_payer_id=2&price_min=10001&price_max=20000&sort=created_time&order=desc';
    const STATIC_CATEGORIES = [
        { name: 'ライト・照明',                       group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=65` },
        { name: 'テレビ・映像機器',                   group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=98` },
        { name: 'オーディオ機器',                     group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=99` },
        { name: '生活家電',                           group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=101` },
        { name: 'ノートPC',                           group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=840` },
        { name: 'PC周辺機器',                         group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=841` },
        { name: 'テレビ',                             group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=848` },
        { name: 'カーナビ',                           group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=1113` },
        { name: 'カーオーディオ',                     group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=1114` },
        { name: 'ETC車載器',                          group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=1117` },
        { name: 'PCパーツ',                           group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=1156` },
        { name: 'アウトドア',                         group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=1164` },
        { name: '美容家電',                           group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=1237` },
        { name: '冷暖房・空調',                       group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=1243` },
        { name: 'ディスプレイ・モニター',             group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=1262` },
        { name: '旅行用家電',                         group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=3117` },
        { name: 'キーボード',                         group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=3710` },
        { name: 'マウス・トラックボール',             group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=3716` },
        { name: '外付けHDD・ドライブ',               group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=3756` },
        { name: 'ルーター・ネットワーク機器',         group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=3770` },
        { name: 'プリンター・複合機',                 group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=3733` },
        { name: 'スキャナー',                         group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=3811` },
        { name: '分配器・切替器',                     group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=3820` },
        { name: 'Webカメラ',                          group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=3829` },
        { name: 'PCスピーカー',                       group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=3831` },
        { name: 'メモリーカード',                     group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=3875` },
        { name: '生活家電・空調',                     group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=4136` },
        { name: '電池・充電池アクセサリー',           group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=4290` },
        { name: '電卓',                               group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=5457` },
        { name: '防犯・セーフティ',                   group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=5497` },
        { name: '電動工具・エア工具',                 group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=5598` },
        { name: '計測・検査',                         group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=5907` },
        { name: 'ゴルフ GPSナビ',                    group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=8096` },
        { name: 'ゴルフ用距離計',                    group: 'CAT',  url: `https://jp.mercari.com/search?${BASE_CAT}&category_id=8097` },
        { name: 'ライト・照明',                       group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=65` },
        { name: 'テレビ・映像機器',                   group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=98` },
        { name: 'オーディオ機器',                     group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=99` },
        { name: '生活家電',                           group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=101` },
        { name: 'ノートPC',                           group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=840` },
        { name: 'PC周辺機器',                         group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=841` },
        { name: 'テレビ',                             group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=848` },
        { name: 'カーナビ',                           group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=1113` },
        { name: 'カーオーディオ',                     group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=1114` },
        { name: 'ETC車載器',                          group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=1117` },
        { name: 'PCパーツ',                           group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=1156` },
        { name: 'アウトドア',                         group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=1164` },
        { name: '美容家電',                           group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=1237` },
        { name: '冷暖房・空調',                       group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=1243` },
        { name: 'ディスプレイ・モニター',             group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=1262` },
        { name: '旅行用家電',                         group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=3117` },
        { name: 'キーボード',                         group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=3710` },
        { name: 'マウス・トラックボール',             group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=3716` },
        { name: '外付けHDD・ドライブ',               group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=3756` },
        { name: 'ルーター・ネットワーク機器',         group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=3770` },
        { name: 'プリンター・複合機',                 group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=3733` },
        { name: 'スキャナー',                         group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=3811` },
        { name: '分配器・切替器',                     group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=3820` },
        { name: 'Webカメラ',                          group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=3829` },
        { name: 'PCスピーカー',                       group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=3831` },
        { name: 'メモリーカード',                     group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=3875` },
        { name: '生活家電・空調',                     group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=4136` },
        { name: '電池・充電池アクセサリー',           group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=4290` },
        { name: '電卓',                               group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=5457` },
        { name: '防犯・セーフティ',                   group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=5497` },
        { name: '電動工具・エア工具',                 group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=5598` },
        { name: '計測・検査',                         group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=5907` },
        { name: 'ゴルフ GPSナビ',                    group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=8096` },
        { name: 'ゴルフ用距離計',                    group: 'CAT2', url: `https://jp.mercari.com/search?${BASE_CAT2}&category_id=8097` },
    ];

    const STATIC_MANUFACTURERS = [
        { name: 'エレコム', group: '1', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3908` },
        { name: 'アイ・オー・データ', group: '1', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=12598` },
        { name: 'サンワサプライ', group: '1', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=4132` },
        { name: 'ホリ', group: '1', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=47396` },
        { name: 'アイリスオーヤマ', group: '1', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2555` },
        { name: 'カシオ', group: '2', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&category_id=113%2C3888%2C4136&brand_id=2905&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'データシステム', group: '2', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=37498` },
        { name: '東芝', group: '2', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3289` },
        { name: 'サンエイ', group: '2', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16172` },
        { name: 'ソニー', group: '2', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3285` },
        { name: 'パナソニック', group: '3', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3291` },
        { name: 'シャープ', group: '3', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&category_id=1027%2C10712%2C1106%2C113%2C1156%2C1206%2C1262%2C1318%2C1328%2C1844%2C2634%2C3%2C3088%2C3134%2C3675%2C3694%2C3875%2C3888%2C4%2C4136%2C5%2C5597%2C6%2C6386%2C69%2C8%2C839%2C840%2C841%2C9%2C968%2C9879&brand_id=3282&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'INAX', group: '3', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16537` },
        { name: '藤井電工', group: '3', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=44586` },
        { name: 'LIXIL', group: '3', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=17518` },
        { name: 'KVK', group: '4', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16671` },
        { name: 'maxell', group: '4', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=13268` },
        { name: '日本アンテナ', group: '4', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=39915` },
        { name: 'Yupiteru', group: '4', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=4191` },
        { name: 'buffalo', group: '4', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16814` },
        { name: '象印', group: '5', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3284` },
        { name: 'MASPRO', group: '5', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=48137` },
        { name: 'PHILIPS', group: '5', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3295` },
        { name: 'GENTOS', group: '5', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3386` },
        { name: 'tanita', group: '5', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2718` },
        { name: 'TWINBIRD', group: '6', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2726` },
        { name: 'ティファール', group: '6', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&category_id=3888%2C4136%2C7&brand_id=2732&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: '三和電子', group: '6', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=31232` },
        { name: 'KOIZUMI', group: '6', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=9091` },
        { name: 'omron', group: '6', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=8945` },
        { name: '日立', group: '7', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3292` },
        { name: 'オーム電機', group: '7', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=25283` },
        { name: '朝日電器', group: '7', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=18988` },
        { name: 'TOTO', group: '7', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=7143` },
        { name: 'DXアンテナ', group: '7', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=37015` },
        { name: 'LOGITEC', group: '8', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=54092` },
        { name: 'TESCOM', group: '8', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=10520` },
        { name: 'KING JIM', group: '8', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16628` },
        { name: 'audio technica', group: '8', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3274` },
        { name: 'YAMAHA', group: '8', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3565` },
        { name: '岩谷産業', group: '9', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2578` },
        { name: 'Karcher', group: '9', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3279` },
        { name: 'エムケー精工', group: '9', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=24400` },
        { name: '三菱電機', group: '9', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%83%91%E3%83%B3%20%E3%81%B5%E3%81%9F%20%E3%83%86%E3%83%BC%E3%83%97%20%E3%83%95%E3%82%A1%E3%82%A4%E3%83%AB%20%E3%83%95%E3%83%A9%E3%82%A4%E3%83%91%E3%83%B3%20%E3%83%86%E3%83%97%E3%83%A9%E3%83%86%E3%83%BC%E3%83%97&brand_id=3302&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'Rinnai', group: '9', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%83%91%E3%83%B3%20%E3%81%B5%E3%81%9F%20%E3%83%86%E3%83%BC%E3%83%97%20%E3%83%95%E3%82%A1%E3%82%A4%E3%83%AB%20%E3%83%95%E3%83%A9%E3%82%A4%E3%83%91%E3%83%B3%20%E3%83%86%E3%83%97%E3%83%A9%E3%83%86%E3%83%BC%E3%83%97&brand_id=17134&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'Verbatim', group: '10', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%83%91%E3%83%B3%20%E3%81%B5%E3%81%9F%20%E3%83%86%E3%83%BC%E3%83%97%20%E3%83%95%E3%82%A1%E3%82%A4%E3%83%AB%20%E3%83%95%E3%83%A9%E3%82%A4%E3%83%91%E3%83%B3%20%E3%83%86%E3%83%97%E3%83%A9%E3%83%86%E3%83%BC%E3%83%97&brand_id=17443&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: '山善', group: '10', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%82%A4%E3%83%B3%E3%82%AF%20%E6%99%82%E8%A8%88&category_id=100%2C10712%2C1106%2C1156%2C1262%2C3675%2C3694%2C3710%2C3716%2C3728%2C3733%2C3756%2C3770%2C3779%2C3811%2C3820%2C3829%2C3830%2C3831%2C3832%2C3875%2C4124%2C4136%2C5457%2C839%2C840%2C968%2C98%2C99&brand_id=17484&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'エプソン', group: '10', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%82%A4%E3%83%B3%E3%82%AF%20%E6%99%82%E8%A8%88&category_id=100%2C10712%2C1106%2C1156%2C1262%2C3675%2C3694%2C3710%2C3716%2C3728%2C3733%2C3756%2C3770%2C3779%2C3811%2C3820%2C3829%2C3830%2C3831%2C3832%2C3875%2C4124%2C4136%2C5457%2C839%2C840%2C968%2C98%2C99&brand_id=10495&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'キヤノン', group: '10', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%82%A4%E3%83%B3%E3%82%AF%20%E6%99%82%E8%A8%88&category_id=100%2C10712%2C1106%2C1156%2C1262%2C3675%2C3694%2C3710%2C3716%2C3728%2C3733%2C3756%2C3770%2C3779%2C3811%2C3820%2C3829%2C3830%2C3831%2C3832%2C3875%2C4124%2C4136%2C5457%2C839%2C840%2C968%2C98%2C99&brand_id=3277&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'NORITZ', group: '10', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=7140` },
        { name: 'crucial', group: '11', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=28504` },
        { name: 'JVC', group: '11', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=31712` },
        { name: 'Vitantonio', group: '11', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2777` },
        { name: 'HATAYA', group: '11', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=41478` },
        { name: 'PIAA', group: '11', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=42426` },
        { name: 'Kalita', group: '12', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2629` },
        { name: 'CAR MATE', group: '12', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=25978` },
        { name: 'IPF', group: '12', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=18328` },
        { name: 'Pioneer', group: '12', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=4129` },
        { name: 'Microsoft', group: '12', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3300` },
        { name: 'NEC', group: '13', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3255` },
        { name: 'OLYMPUS', group: '13', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3276` },
        { name: 'ハクバ', group: '13', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=7205` },
        { name: 'エーモン', group: '13', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=23430` },
        { name: 'アオシマ', group: '13', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=18569` },
        { name: 'ボッシュ', group: '14', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=1131` },
        { name: 'ドリテック', group: '14', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2740` },
        { name: 'ダイニチ', group: '14', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2711` },
        { name: 'エアテックス', group: '15', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=23040` },
        { name: 'カクダイ', group: '15', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16595` },
        { name: 'ムラテックKDS', group: '15', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=49681` },
        { name: 'マックス', group: '16', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16801` },
        { name: 'アネスト岩田', group: '16', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=19602` },
        { name: 'スズキット', group: '16', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=33850` },
        { name: 'タスカム', group: '16', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=15553` },
        { name: 'ケンコートキナー', group: '16', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=4196` },
        { name: 'ナカバヤシ', group: '17', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16921` },
        { name: 'タイガー魔法瓶', group: '17', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=35676` },
        { name: '白光', group: '17', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=41538` },
        { name: 'タカギ', group: '17', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=35895` },
        { name: 'メリタ', group: '18', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=17139` },
        { name: 'タジマ', group: '18', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=36031` },
        { name: 'ZOOM', group: '18', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2144` },
        { name: 'キャットアイ', group: '18', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3347` },
        { name: 'ブラザー', group: '18', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=15339` },
        { name: 'キャプテンスタッグ', group: '19', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2636` },
        { name: 'パイロット', group: '19', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=10505` },
        { name: '高儀', group: '19', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=35896` },
        { name: 'コクヨ', group: '19', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16649` },
        { name: '貝印', group: '20', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2620` },
        { name: 'サーモス', group: '20', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2669` },
        { name: 'ドウシシャ', group: '20', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2737` },
        { name: 'ライソン', group: '20', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16725` },
        { name: 'シマノ', group: '20', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3391` },
        { name: 'マキタ', group: '21', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=9916` },
        { name: 'タミヤ', group: '21', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=36300` },
        { name: '家電カテゴリ', group: '22', url: `https://jp.mercari.com/search?category_id=1244%2C1245%2C1246%2C1248%2C1250%2C1251%2C1252%2C1253%2C4142%2C4143%2C4150%2C4158%2C4184%2C4188%2C4193%2C4198%2C4231%2C4232%2C4246%2C4290%2C4293%2C865%2C866%2C867%2C869%2C870%2C871%2C873%2C874%2C875%2C878&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&47295d80-5839-4237-bbfc-deb44b4e7999=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'カメラカテゴリ', group: '22', url: `https://jp.mercari.com/search?category_id=1255%2C4021%2C4074%2C4081%2C4096%2C4121%2C4122%2C4124%2C843%2C845%2C846%2C847%2C98%2C99&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'スマホカテゴリ', group: '22', url: `https://jp.mercari.com/search?category_id=10792%2C10793%2C1106%2C1156%2C1209%2C1262%2C1689%2C3660%2C3662%2C3663%2C3666%2C3673%2C3674%2C3690%2C3691%2C3692%2C3693%2C3703%2C3705%2C3707%2C3709%2C3710%2C3716%2C3728%2C3733%2C3756%2C3770%2C3779%2C3811%2C3820%2C3829%2C3830%2C3831%2C3832%2C3834%2C3839%2C3844%2C3848%2C3875%2C983%2C984%2C986&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&88ddea4d-0c5e-4117-81e9-02c0848cbab4=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'エレコム', group: '1', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3908` },
        { name: 'アイ・オー・データ', group: '1', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=12598` },
        { name: 'サンワサプライ', group: '1', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=4132` },
        { name: 'ホリ', group: '1', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=47396` },
        { name: 'アイリスオーヤマ', group: '1', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2555` },
        { name: 'カシオ', group: '2', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&category_id=113%2C3888%2C4136&brand_id=2905&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'データシステム', group: '2', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3749` },
        { name: '東芝', group: '2', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3289` },
        { name: 'サンエイ', group: '2', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16172` },
        { name: 'ソニー', group: '2', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3285` },
        { name: 'パナソニック', group: '3', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3291` },
        { name: 'シャープ', group: '3', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&category_id=1027%2C10712%2C1106%2C113%2C1156%2C1206%2C1262%2C1318%2C1328%2C1844%2C2634%2C3%2C3088%2C3134%2C3675%2C3694%2C3875%2C3888%2C4%2C4136%2C5%2C5597%2C6%2C6386%2C69%2C8%2C839%2C840%2C841%2C9%2C968%2C9879&brand_id=3282&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'INAX', group: '3', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16537` },
        { name: '藤井電工', group: '3', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=44586` },
        { name: 'LIXIL', group: '3', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=17518` },
        { name: 'KVK', group: '4', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16671` },
        { name: 'maxell', group: '4', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=13268` },
        { name: '日本アンテナ', group: '4', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=39915` },
        { name: 'Yupiteru', group: '4', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=4191` },
        { name: 'buffalo', group: '4', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16814` },
        { name: '象印', group: '5', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3284` },
        { name: 'MASPRO', group: '5', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=48137` },
        { name: 'PHILIPS', group: '5', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3295` },
        { name: 'GENTOS', group: '5', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3386` },
        { name: 'tanita', group: '5', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2718` },
        { name: 'TWINBIRD', group: '6', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2726` },
        { name: 'ティファール', group: '6', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&category_id=3888%2C4136%2C7&brand_id=2732&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: '三和電子', group: '6', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=31232` },
        { name: 'KOIZUMI', group: '6', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=9091` },
        { name: 'omron', group: '6', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=8945` },
        { name: '日立', group: '7', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3292` },
        { name: 'オーム電機', group: '7', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=25283` },
        { name: '朝日電器', group: '7', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=18988` },
        { name: 'TOTO', group: '7', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=7143` },
        { name: 'DXアンテナ', group: '7', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=37015` },
        { name: 'LOGITEC', group: '8', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=54092` },
        { name: 'TESCOM', group: '8', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=10520` },
        { name: 'KING JIM', group: '8', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16628` },
        { name: 'audio technica', group: '8', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3274` },
        { name: 'YAMAHA', group: '8', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3565` },
        { name: '岩谷産業', group: '9', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2578` },
        { name: 'Karcher', group: '9', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3279` },
        { name: 'エムケー精工', group: '9', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=24400` },
        { name: '三菱電機', group: '9', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%83%91%E3%83%B3%20%E3%81%B5%E3%81%9F%20%E3%83%86%E3%83%BC%E3%83%97%20%E3%83%95%E3%82%A1%E3%82%A4%E3%83%AB%20%E3%83%95%E3%83%A9%E3%82%A4%E3%83%91%E3%83%B3%20%E3%83%86%E3%83%97%E3%83%A9%E3%83%86%E3%83%BC%E3%83%97&brand_id=3302&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'Rinnai', group: '9', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%83%91%E3%83%B3%20%E3%81%B5%E3%81%9F%20%E3%83%86%E3%83%BC%E3%83%97%20%E3%83%95%E3%82%A1%E3%82%A4%E3%83%AB%20%E3%83%95%E3%83%A9%E3%82%A4%E3%83%91%E3%83%B3%20%E3%83%86%E3%83%97%E3%83%A9%E3%83%86%E3%83%BC%E3%83%97&brand_id=17134&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'Verbatim', group: '10', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%83%91%E3%83%B3%20%E3%81%B5%E3%81%9F%20%E3%83%86%E3%83%BC%E3%83%97%20%E3%83%95%E3%82%A1%E3%82%A4%E3%83%AB%20%E3%83%95%E3%83%A9%E3%82%A4%E3%83%91%E3%83%B3%20%E3%83%86%E3%83%97%E3%83%A9%E3%83%86%E3%83%BC%E3%83%97&brand_id=17443&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: '山善', group: '10', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%82%A4%E3%83%B3%E3%82%AF%20%E6%99%82%E8%A8%88&category_id=100%2C10712%2C1106%2C1156%2C1262%2C3675%2C3694%2C3710%2C3716%2C3728%2C3733%2C3756%2C3770%2C3779%2C3811%2C3820%2C3829%2C3830%2C3831%2C3832%2C3875%2C4124%2C4136%2C5457%2C839%2C840%2C968%2C98%2C99&brand_id=17484&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'エプソン', group: '10', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%82%A4%E3%83%B3%E3%82%AF%20%E6%99%82%E8%A8%88&category_id=100%2C10712%2C1106%2C1156%2C1262%2C3675%2C3694%2C3710%2C3716%2C3728%2C3733%2C3756%2C3770%2C3779%2C3811%2C3820%2C3829%2C3830%2C3831%2C3832%2C3875%2C4124%2C4136%2C5457%2C839%2C840%2C968%2C98%2C99&brand_id=10495&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'キヤノン', group: '10', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%82%A4%E3%83%B3%E3%82%AF%20%E6%99%82%E8%A8%88&category_id=100%2C10712%2C1106%2C1156%2C1262%2C3675%2C3694%2C3710%2C3716%2C3728%2C3733%2C3756%2C3770%2C3779%2C3811%2C3820%2C3829%2C3830%2C3831%2C3832%2C3875%2C4124%2C4136%2C5457%2C839%2C840%2C968%2C98%2C99&brand_id=3277&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'NORITZ', group: '10', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=7140` },
        { name: 'crucial', group: '11', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=28504` },
        { name: 'JVC', group: '11', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=31712` },
        { name: 'Vitantonio', group: '11', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2777` },
        { name: 'HATAYA', group: '11', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=41478` },
        { name: 'PIAA', group: '11', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=42426` },
        { name: 'Kalita', group: '12', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2629` },
        { name: 'CAR MATE', group: '12', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=25978` },
        { name: 'IPF', group: '12', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=18328` },
        { name: 'Pioneer', group: '12', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=4129` },
        { name: 'Microsoft', group: '12', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3300` },
        { name: 'NEC', group: '13', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3255` },
        { name: 'OLYMPUS', group: '13', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3276` },
        { name: 'ハクバ', group: '13', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=7205` },
        { name: 'エーモン', group: '13', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=23430` },
        { name: 'アオシマ', group: '13', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=18569` },
        { name: 'ボッシュ', group: '14', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=1131` },
        { name: 'ドリテック', group: '14', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2740` },
        { name: 'ダイニチ', group: '14', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2711` },
        { name: 'エアテックス', group: '15', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=23040` },
        { name: 'カクダイ', group: '15', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16595` },
        { name: 'ムラテックKDS', group: '15', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=49681` },
        { name: 'マックス', group: '16', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16801` },
        { name: 'アネスト岩田', group: '16', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=19602` },
        { name: 'スズキット', group: '16', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=33850` },
        { name: 'タスカム', group: '16', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=15553` },
        { name: 'ケンコートキナー', group: '16', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=4196` },
        { name: 'ナカバヤシ', group: '17', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16921` },
        { name: 'タイガー魔法瓶', group: '17', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=35676` },
        { name: '白光', group: '17', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=41538` },
        { name: 'タカギ', group: '17', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=35895` },
        { name: 'メリタ', group: '18', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=17139` },
        { name: 'タジマ', group: '18', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=36031` },
        { name: 'ZOOM', group: '18', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2144` },
        { name: 'キャットアイ', group: '18', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3347` },
        { name: 'ブラザー', group: '18', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=15339` },
        { name: 'キャプテンスタッグ', group: '19', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2636` },
        { name: 'パイロット', group: '19', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=10505` },
        { name: '高儀', group: '19', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=35896` },
        { name: 'コクヨ', group: '19', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16649` },
        { name: '貝印', group: '20', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2620` },
        { name: 'サーモス', group: '20', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2669` },
        { name: 'ドウシシャ', group: '20', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2737` },
        { name: 'ライソン', group: '20', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16725` },
        { name: 'シマノ', group: '20', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3391` },
        { name: 'マキタ', group: '21', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=9916` },
        { name: 'タミヤ', group: '21', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=36300` },
        { name: '家電カテゴリ', group: '22', url: `https://jp.mercari.com/search?category_id=1244%2C1245%2C1246%2C1248%2C1250%2C1251%2C1252%2C1253%2C4142%2C4143%2C4150%2C4158%2C4184%2C4188%2C4193%2C4198%2C4231%2C4232%2C4246%2C4290%2C4293%2C865%2C866%2C867%2C869%2C870%2C871%2C873%2C874%2C875%2C878&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&47295d80-5839-4237-bbfc-deb44b4e7999=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'カメラカテゴリ', group: '22', url: `https://jp.mercari.com/search?category_id=1255%2C4021%2C4074%2C4081%2C4096%2C4121%2C4122%2C4124%2C843%2C845%2C846%2C847%2C98%2C99&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        { name: 'スマホカテゴリ', group: '22', url: `https://jp.mercari.com/search?category_id=10792%2C10793%2C1106%2C1156%2C1209%2C1262%2C1689%2C3660%2C3662%2C3663%2C3666%2C3673%2C3674%2C3690%2C3691%2C3692%2C3693%2C3703%2C3705%2C3707%2C3709%2C3710%2C3716%2C3728%2C3733%2C3756%2C3770%2C3779%2C3811%2C3820%2C3829%2C3830%2C3831%2C3832%2C3834%2C3839%2C3844%2C3848%2C3875%2C983%2C984%2C986&price_min=10001&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&88ddea4d-0c5e-4117-81e9-02c0848cbab4=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088` },
        // 2026-08-28追加：manufacturersシートに追加したがこのSTATIC_MANUFACTURERSに
        // 反映されていなかった9件。自動リサーチ(?auto_research=ALL)も手動クローラー
        // リサーチもこの固定配列を使う仕様のため、シート追加だけでは反映されない。
        { name: 'カロッツェリア', group: '23', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=57325` },
        { name: 'BRUNO', group: '23', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=10011` },
        { name: 'アイホン', group: '23', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=18382` },
        { name: 'ムサシ', group: '23', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16900` },
        { name: 'ボンマック', group: '23', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=47613` },
        { name: 'ピクセラ', group: '23', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=42904` },
        { name: 'レコルト', group: '23', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=53520` },
        { name: 'CFD販売', group: '23', url: `https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=31328` },
    ];

    // 2026-09-07追加：STATIC_MANUFACTURERS/STATIC_CATEGORIESは手動で追記しない限り
    // manufacturersシートへの新規追加が反映されない構造だった。実測でシートが286件
    // まで育っているのに対し、この固定配列は144件（ユニーク）までしか追いついて
    // いなかったと判明（リアルタイムリサーチ側の固定リストとの比較で発覚）。
    // サーバーの/get-manufacturersからシートを正本として動的に取得し、シートが
    // 更新されれば次回実行時から自動的に反映されるようにする。サーバー未起動時は
    // 従来の固定配列にフォールバックする。
    // カテゴリかどうかの判定はシートのgroup列の表記に依存せず、URLに category_id が
    // ありbrand_idが無いことで機械的に判定する（ページ深度のメーカー/カテゴリ分岐
    // ＝MAX_PAGES_RESEARCH_CATを、シート側のグループ表記のゆれに影響されず
    // 確実に適用するため）。
    function isCategoryUrl(url) {
        return /category_id=/.test(url || '') && !/brand_id=/.test(url || '');
    }

    // 2026-10-18修正：以前はサーバー未起動・取得失敗時にSTATIC_MANUFACTURERS/
    // STATIC_CATEGORIES（手動更新が前提の古い固定配列）へ黙ってフォールバックしていた。
    // 10/18夜、PCを1日放置した後のコールドスタート（サーバー起動直後）で発生：
    // サーバーのリスト読み込みが終わる前にこの取得が走り、フォールバックが発動して
    // 326社の現行リストではなく274社（206+68＝固定配列の件数と完全一致）の古いリストで
    // 一晩分のARが実行されていた（新規追加した5ブランド・3カテゴリが丸ごと巡回対象外に
    // なっていたことに気づけなかった）。「動くが古いデータ」は「エラーで中断」より
    // タチが悪いという判断（feedback_fail_fast_no_degraded_mode）で、黙ったフォールバックを
    // 廃止。サーバーがまだ起動中なだけの一時的な失敗はリトライで吸収し、それでも
    // ダメなら明確に失敗として知らせ、古いデータで実行しない。
    const MFR_FETCH_MAX_RETRY    = 5;
    const MFR_FETCH_RETRY_DELAY  = 4000;

    function fetchDynamicManufacturersOnce() {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method:  'GET',
                url:     'http://localhost:8766/get-manufacturers',
                timeout: 8000,
                onload: res => {
                    try {
                        const data = JSON.parse(res.responseText);
                        const all  = (data.manufacturers || []).filter(m => m.url);
                        if (all.length > 0) {
                            const mfrs       = all.filter(m => !isCategoryUrl(m.url));
                            // 2026-09-20変更：以前は全カテゴリ行のgroupを'CAT'に上書きしていたが、
                            // シートのグループ名（カテゴリ家電/PC/AV/住宅工具等）を保持して個別に選べるようにした。
                            // 深さの上限(20ページ)はURL判定(isCategoryUrl)で適用するのでgroupに依存しない。
                            const categories = all.filter(m => isCategoryUrl(m.url)).map(m => ({
                                ...m, group: m.group || 'CAT', isCat: true, optIn: false,
                            }));
                            resolve({ mfrs, categories });
                            return;
                        }
                        reject(new Error('manufacturersシートが空、またはURL有効な行が0件'));
                    } catch (e) {
                        reject(new Error('応答の解析に失敗: ' + e.message));
                    }
                },
                onerror:   () => reject(new Error('サーバーに接続できません')),
                ontimeout: () => reject(new Error('サーバー応答タイムアウト')),
            });
        });
    }

    async function fetchDynamicManufacturers(onRetry) {
        let lastError;
        for (let attempt = 0; attempt <= MFR_FETCH_MAX_RETRY; attempt++) {
            try {
                return await fetchDynamicManufacturersOnce();
            } catch (e) {
                lastError = e;
                if (attempt < MFR_FETCH_MAX_RETRY) {
                    if (onRetry) onRetry(attempt + 1, MFR_FETCH_MAX_RETRY, e);
                    await sleep(MFR_FETCH_RETRY_DELAY);
                }
            }
        }
        throw new Error(`メーカーリスト取得失敗（${MFR_FETCH_MAX_RETRY + 1}回試行）: ${lastError.message}`);
    }

    let _dynMfrsPromise = null;
    function getManufacturersDynamic(onRetry) {
        if (!_dynMfrsPromise) _dynMfrsPromise = fetchDynamicManufacturers(onRetry);
        return _dynMfrsPromise;
    }

    const ITEM_SEL    = 'div.merItemThumbnail[itemtype="ITEM_TYPE_MERCARI"]';
    const NAME_SEL    = '[data-testid="thumbnail-item-name"]';
    const PRICE_SEL   = '.merPrice span:last-child';
    const IMAGE_SEL   = 'img';
    const NEXT_SEL    = '[data-testid="pagination-next-button"] a';
    const SCROLL_STEP = Math.floor(window.innerHeight * 0.75);
    const SCROLL_WAIT = 600;
    const MAX_SCROLL  = 90000;

    // ========== UI ==========
    // 2026-11-08：各スクリプトが個別にposition:fixedでボタンを置いていたため画面の
    // 左右に大量のボタンが積み重なり、メルカリ自体の絞り込みフィルターにまで重なって
    // 見た目が乱れていた（ユーザー指摘）。右下の1つの丸いトグルボタンを押した時だけ
    // 展開するパネルに統合し、普段は画面を覆わないようにする。他スクリプト
    // （mercari_auto_collector・mercari_desc_model_finder・mercari_page1_research）も
    // 同じ関数を複製して同じパネル/グループへ追加する（他スクリプトが先に作っていれば
    // それを再利用）。
    function _amacariGetPanel() {
        let panel = document.getElementById('amacari-tools-panel');
        if (panel) return panel;
        const toggleBtn = document.createElement('button');
        toggleBtn.id = 'amacari-tools-toggle';
        toggleBtn.textContent = '🛠';
        toggleBtn.title = 'Amacariツール';
        toggleBtn.style.cssText = `
            position:fixed; bottom:20px; left:20px; z-index:100000;
            width:48px; height:48px; border-radius:50%; border:none;
            background:#263238; color:#fff; font-size:20px; cursor:pointer;
            box-shadow:0 2px 8px rgba(0,0,0,0.4);
        `;
        panel = document.createElement('div');
        panel.id = 'amacari-tools-panel';
        panel.style.cssText = `
            position:fixed; bottom:76px; left:20px; z-index:99999;
            display:none; flex-direction:column; gap:10px;
            background:rgba(18,18,18,0.94); padding:14px; border-radius:12px;
            max-height:78vh; overflow-y:auto; min-width:230px;
            box-shadow:0 4px 18px rgba(0,0,0,0.5);
        `;
        toggleBtn.addEventListener('click', () => {
            panel.style.display = (panel.style.display === 'flex') ? 'none' : 'flex';
        });
        document.body.appendChild(panel);
        document.body.appendChild(toggleBtn);
        return panel;
    }
    function _amacariGetGroup(label, order) {
        const panel = _amacariGetPanel();
        const groupId = 'amacari-group-' + label;
        let group = document.getElementById(groupId);
        if (group) return group;
        group = document.createElement('div');
        group.id = groupId;
        group.style.cssText = `order:${order}; display:flex; flex-direction:column; gap:6px;`;
        const title = document.createElement('div');
        title.textContent = label;
        title.style.cssText = 'color:#9e9e9e; font-size:11px; font-weight:700; letter-spacing:0.04em; margin-top:2px;';
        group.appendChild(title);
        panel.appendChild(group);
        return group;
    }

    // 2026-11-08：_amacariGetPanel/_amacariGetGroupはdocument.bodyへ即appendするため、
    // ボタン本体の設置は従来通り危険な時間帯（広告枠の初期化）が過ぎるまでmountReal()で
    // 遅延させる（ボタン生成自体＝createElementは安全。危険なのはappendChildのみ）。
    const statusEl = document.createElement('div');
    statusEl.style.cssText = `
        background:rgba(0,0,0,0.5); color:#fff; padding:6px 10px;
        border-radius:6px; font-size:12px; display:none; max-width:280px; text-align:left;
    `;
    const _amacariBtnBase = `
        padding:11px 20px; color:#fff; border:none; border-radius:8px;
        font-size:14px; font-weight:600; cursor:pointer;
        box-shadow:0 2px 6px rgba(0,0,0,0.3);
    `;
    const startBtn = document.createElement('button');
    startBtn.textContent = 'リサーチ';
    startBtn.style.cssText = _amacariBtnBase + 'background:#2196F3;';
    const stopBtn = document.createElement('button');
    stopBtn.textContent = '中止';
    stopBtn.style.cssText = _amacariBtnBase + 'background:#f44336; display:none;';
    const batchBtn = document.createElement('button');
    batchBtn.textContent = 'クローラーリサーチ';
    batchBtn.style.cssText = _amacariBtnBase + 'background:#9C27B0;';
    // 2026-11-08追加：確定済み型番リスト（リピート型番＋過去仕入れ実績）を
    // 能動的にメルカリ検索する「リピート検索」。待機期間の穴埋め用。
    const repeatSearchBtn = document.createElement('button');
    repeatSearchBtn.textContent = 'リピート検索';
    repeatSearchBtn.style.cssText = _amacariBtnBase + 'background:#00796B;';
    // 2026-11-08追加：リピート検索の速度改善実験用（並列フェッチ＋バッチ送信）。
    // 安定版のrunRepeatSearch()は一切変更せず、別関数・別ボタンとして並存させる
    // （実験がうまくいかなくても既存の動作にノーリスクで戻せるようにするため）。
    const repeatSearchFastBtn = document.createElement('button');
    repeatSearchFastBtn.textContent = 'リピート検索(高速・実験)';
    repeatSearchFastBtn.style.cssText = 'padding:8px 14px; background:#004D40; color:#fff; border:none; border-radius:8px; font-size:12px; font-weight:600; cursor:pointer; box-shadow:0 2px 6px rgba(0,0,0,0.3);';

    const deepScanBtn = document.createElement('button');
    deepScanBtn.textContent = '深堀り分析（売り切れ）';
    deepScanBtn.style.cssText = 'padding:8px 14px; background:#555; color:#fff; border:none; border-radius:8px; font-size:12px; font-weight:600; cursor:pointer; box-shadow:0 2px 6px rgba(0,0,0,0.3);';
    const deepScanMultiBtn = document.createElement('button');
    deepScanMultiBtn.textContent = '深堀り分析（複数メーカー）';
    deepScanMultiBtn.style.cssText = 'padding:8px 14px; background:#333; color:#fff; border:none; border-radius:8px; font-size:12px; font-weight:600; cursor:pointer; box-shadow:0 2px 6px rgba(0,0,0,0.3);';

    // ページ初期化直後（広告枠の初期化タイミング）に一度だけ、
    // 見慣れないDOM要素を巻き込んで消す処理が走ることがあるため、
    // 「見張り役」の要素で危険な時間帯が過ぎるのを確認してから本体を設置する
    (function mountAfterDangerWindow() {
        let mounted = false;

        const sentinel = document.createElement('div');
        sentinel.style.cssText = 'position:fixed;bottom:0;right:0;width:1px;height:1px;opacity:0;pointer-events:none;';
        document.body.appendChild(sentinel);

        function mountReal() {
            if (mounted) return;
            mounted = true;
            const researchGroup = _amacariGetGroup('リサーチ', 20);
            researchGroup.appendChild(statusEl);
            researchGroup.appendChild(startBtn);
            researchGroup.appendChild(batchBtn);
            researchGroup.appendChild(repeatSearchBtn);
            researchGroup.appendChild(repeatSearchFastBtn);
            researchGroup.appendChild(stopBtn);
            const analysisGroup = _amacariGetGroup('分析（一回限り）', 40);
            analysisGroup.appendChild(deepScanBtn);
            analysisGroup.appendChild(deepScanMultiBtn);
        }

        const mo = new MutationObserver((mutations) => {
            for (const m of mutations) {
                if ([...m.removedNodes].includes(sentinel)) {
                    mo.disconnect();
                    setTimeout(mountReal, 500); // 消えたのを確認できたら少し余裕を見て本体を設置
                    return;
                }
            }
        });
        mo.observe(document.body, { childList: true });

        // 見張り役が一定時間消えなければ、危険な時間帯は無かったとみなして設置する
        setTimeout(() => {
            mo.disconnect();
            if (document.body.contains(sentinel)) sentinel.remove();
            mountReal();
        }, 6000);
    })();

    // ========== 状態 ==========
    let running = false;
    let items   = {};

    function updateStatus(msg) {
        statusEl.style.display = 'block';
        statusEl.textContent   = msg;
    }
    function setRunningUI(on) {
        startBtn.style.display = on ? 'none'  : 'block';
        stopBtn.style.display  = on ? 'block' : 'none';
        if (!on) {
            crawlActive = false;
            if (document.title.startsWith(CRAWL_TITLE)) document.title = document.title.slice(CRAWL_TITLE.length);
        }
    }
    const CRAWL_TITLE = '🔴巡回中・このタブは使わない｜';
    // 2026-12-07追加（v3.98）：クローラーリサーチ中にタブを閉じる・再読み込み・ブックマーク等で
    // 別のページを開こうとすると、Chromeの「このサイトを離れますか？」を出す。12/6 23:10、巡回中の
    // タブでブックマーク（Chatwork）を開いたとみられ、エラーも完了記録も出さずに約150社と
    // ヤフフリが未実行のまま止まった。巡回が終わる・中止ボタン・途中終了では setRunningUI(false) で
    // 外れるので、終了後のヤフフリへの自動移動は止めない。
    let crawlActive = false;
    window.addEventListener('beforeunload', (e) => {
        if (!(crawlActive && running)) return;
        e.preventDefault();
        e.returnValue = '';
    });
    function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

    // 2026-10-15追加：テンプレート再取得の待ちが「10秒待って1回だけ確認」の固定待機
    // だったため、新タブの読み込みが10秒よりわずかに遅れただけで再取得失敗と誤判定
    // されるケースがあった（根本原因のMercari側トークン失効理由自体は特定不能だが、
    // この「待ち方」自体は改善できる）。1秒おきに最大20秒までポーリングするよう変更。
    async function waitForTemplate(maxMs) {
        const interval = 1000;
        const deadline = Date.now() + (maxMs || 20000);
        while (Date.now() < deadline) {
            if (_getSharedTpl()) return true;
            await sleep(interval);
        }
        return !!_getSharedTpl();
    }

    // ========== fetch化: 共有テンプレートから直接API呼び出し（v2.2） ==========
    const _SHARED_TPL_KEY = 'mercari_api_shared_tpl';
    const _uw = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;

    function _getSharedTpl() {
        try {
            const s = _uw.localStorage.getItem(_SHARED_TPL_KEY);
            return s ? JSON.parse(s) : null;
        } catch(e) { return null; }
    }

    // 2026-12-28追加（v4.0）：巡回先URLの sort=created_time はAPIに渡っておらず、最初に開いた「sony」検索
    // （並び順の指定なし＝おすすめ順）のひな形の並び順が全巡回先で使われていた。メルカリShopsも取得枠の23%を
    // 占めていた。最初に開くページを「新しい順・個人出品だけ」にし、そのページ自身が送った指定を控えておいて、
    // 検索のたびに当てる（巡回中に別の検索を開いてひな形が上書きされても、並び順が変わらない）。
    // 控えが無い時は従来どおりひな形のまま動く。
    const SEED_SEARCH_URL = 'https://jp.mercari.com/search?keyword=sony&status=on_sale&sort=created_time&order=desc&item_types=mercari';
    const _NEWEST_KEY = 'mercari_ar_newest_cond';

    // ひな形の検索条件が「新しい順」なら、並び順と出品種別だけを取り出す。違えばnull
    function _pickNewestCond(tpl) {
        try {
            const sc = JSON.parse(tpl.body).searchCondition || {};
            if (!/CREATED/i.test(String(sc.sort || '')) || !/DESC/i.test(String(sc.order || ''))) return null;
            const cond = { sort: sc.sort, order: sc.order };
            // 出品種別は「個人出品だけ」の1種類に絞られている時だけ控える
            if (Array.isArray(sc.itemTypes) && sc.itemTypes.length === 1 && /MERCARI/i.test(String(sc.itemTypes[0]))) cond.itemTypes = sc.itemTypes;
            return cond;
        } catch (e) { return null; }
    }

    function _getNewestCond() {
        try { return JSON.parse(_uw.localStorage.getItem(_NEWEST_KEY) || 'null'); } catch (e) { return null; }
    }

    function _applyNewestCond(sc) {
        const c = _getNewestCond();
        if (!c || !c.sort || !c.order) return '';
        sc.sort = c.sort;
        sc.order = c.order;
        if (c.itemTypes) sc.itemTypes = c.itemTypes;
        return c.itemTypes ? '新しい順・個人のみ' : '新しい順';
    }

    // 最初に開くページ（SEED_SEARCH_URL）の上でだけ動き、最大30秒ひな形を待って控える
    (async function rememberNewestCond() {
        const p = new URLSearchParams(location.search);
        if (location.pathname !== '/search' || p.get('keyword') !== 'sony' || p.get('sort') !== 'created_time' || p.get('item_types') !== 'mercari') return;
        for (let i = 0; i < 30; i++) {
            const tpl = _getSharedTpl();
            const cond = tpl && _pickNewestCond(tpl);
            if (cond && (cond.itemTypes || i >= 10)) {
                _uw.localStorage.setItem(_NEWEST_KEY, JSON.stringify(cond));
                console.log('[AR] 新しい順の指定を控えました', cond);
                return;
            }
            await sleep(1000);
        }
        console.warn('[AR] 新しい順の指定を読み取れませんでした（従来の並び順で動きます）');
    })();

    async function fetchCheckerItems(mfrUrl, ctx) {
        const tpl = _getSharedTpl();
        if (!tpl) throw new Error('NO_TEMPLATE');

        const sp = new URLSearchParams(new URL(mfrUrl).search);
        const keyword = sp.get('keyword') || '';
        const excludeKeyword = sp.get('exclude_keyword') || '';
        const brandId = sp.get('brand_id');
        const statusMap = { sold_out: 'STATUS_SOLD_OUT', on_sale: 'STATUS_ON_SALE' };
        const apiStatus = statusMap[sp.get('status') || 'on_sale'] || 'STATUS_ON_SALE';

        const allItems = {};
        let pageToken = '';

        // 2026-09-02修正：140社・536回分の[ページ深度]ログを集計した結果、新規発見の
        // 頭打ちページは中央値1ページ目・90パーセンタイルでも7ページ目だった（20ページ目まで
        // 律儀に掘っても大半のメーカーで8ページ目以降はほぼ何も新規発見していなかった）。
        // 所要時間短縮のため20→8ページに削減。
        // 2026-09-07修正：メルカリ/ヤフーフリマ分離後の[ページ深度]再分析で、メーカー個別
        // クロールと「グループ:CAT」のカテゴリ横断クロールとで傾向が全く違うと判明。メーカーは
        // ほぼ全て3〜4ページで飽和済み（8ページは深すぎる）。カテゴリは逆に、深いページほど
        // 「初めて見るID」だらけ（重複率が下がっていく逆転パターン）——これはカテゴリ横断クロールが
        // 比較的新しく追加された対象で、深いページまで潜った履歴自体がまだ薄いため、既知ID照合が
        // 効いていないだけと考えられる（謎の異常ではなく、履歴不足による一時的な現象）。
        // カテゴリはこの深さでの巡回実績を積むためあえて20ページに増やす。20が本当の飽和点という
        // 確証は無いため、20ページ目でもまだ重複率が低いようなら次回さらに見直すこと。
        const MAX_PAGES_RESEARCH_MFR  = 4;
        const MAX_PAGES_RESEARCH_CAT  = 20;
        const MAX_PAGES_RESEARCH_TEST = 8;  // 2026-09-10：ヒット条件実験（TESTグループ）用に少し深めに
        // 2026-12-30追加：新しい順の2夜目（12/29夜）でも、最後のページまで初めて見る出品が8割前後続き、
        // 1日分に届いていなかった巡回先だけ深くする。同じ名前の10,001円以上の行は4ページほどで
        // 足りているため、カテゴリは1万円以下の行だけ。ほかの巡回先は今のページ数で1日分に届いている。
        const EXTRA_PAGES = { 'パナソニック': 15, '生活家電・空調': 40, 'スマホカテゴリ': 40 };
        const _extraPages = (ctx && Object.prototype.hasOwnProperty.call(EXTRA_PAGES, ctx.name)
            && (ctx.name === 'パナソニック' || Number(sp.get('price_max')) <= 10000)) ? EXTRA_PAGES[ctx.name] : 0;
        const MAX_PAGES_RESEARCH = _extraPages ? _extraPages : ((ctx && ctx.group === 'CAT') || isCategoryUrl(mfrUrl)) ? MAX_PAGES_RESEARCH_CAT
            : (ctx && ctx.group === 'TEST') ? MAX_PAGES_RESEARCH_TEST
            : MAX_PAGES_RESEARCH_MFR;
        for (let page = 0; page < MAX_PAGES_RESEARCH; page++) {
            const bodyObj = JSON.parse(tpl.body);
            const sc = bodyObj.searchCondition = bodyObj.searchCondition || {};
            sc.keyword = keyword;
            sc.excludeKeyword = excludeKeyword;
            sc.status = [apiStatus];
            const categoryId = sp.get('category_id');
            if (categoryId) { sc.categoryId = categoryId.split(',').map(Number); } else { delete sc.categoryId; }
            const priceMin = sp.get('price_min') ? Number(sp.get('price_min')) : null;
            const priceMax = sp.get('price_max') ? Number(sp.get('price_max')) : null;
            if (priceMin != null) sc.priceMin = priceMin; else delete sc.priceMin;
            if (priceMax != null) sc.priceMax = priceMax; else delete sc.priceMax;
            if (brandId) { sc.brandId = [parseInt(brandId)]; } else { delete sc.brandId; }
            if (sp.get('item_condition_id')) sc.itemConditionId = sp.get('item_condition_id').split(',').map(Number);
            if (sp.get('shipping_payer_id')) sc.shippingPayerId = sp.get('shipping_payer_id').split(',').map(Number);
            const sortLabel = apiStatus === 'STATUS_ON_SALE' ? _applyNewestCond(sc) : '';
            bodyObj.pageToken = pageToken;
            bodyObj.pageSize = 120;

            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 15000);
            let data;
            try {
                const res = await fetch(tpl.url, {
                    method: tpl.method,
                    headers: tpl.headers,
                    credentials: 'include',
                    body: JSON.stringify(bodyObj),
                    signal: ctrl.signal,
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                // 2026-11-29修正：以前はヘッダー受信直後にclearTimeoutしていたため、本文が
                // 途中で途切れるとres.json()が永久に待ち、終了報告も送らずに巡回が黙って止まった
                // （11/27夜 01:17 キーボードの後で停止・10/14夜も同じ場所で停止）。本文の受信まで
                // 15秒タイマーを効かせる。
                data = await res.json();
                clearTimeout(timer);
            } catch(e) {
                clearTimeout(timer);
                if (e.name === 'AbortError') throw new Error('メルカリ応答なし（15秒）');
                throw e;
            }

            (data.items || []).forEach(item => {
                const id = item.id || item.itemId;
                if (!id || !item.name || item.price == null) return;
                if (item.auction && item.auction.bidDeadline) return;
                // 2026-11-08追加：メーカー名と型番を組み合わせた精度向上のため、
                // mercari_auto_collector.user.jsで既に実績のあるitemBrandを
                // リサーチ側でも拾ってサーバーへ送る（まずは[メーカー要確認]タグを
                // 付けるだけの緩い運用で様子見）。itemCategoryも存在すれば同様に拾う。
                const ib = item.itemBrand;
                const brand = (ib && ib.id) ? { id: String(ib.id), name: ib.name || '' } : null;
                const ic = item.itemCategory;
                const category = (ic && ic.id) ? { id: String(ic.id), name: ic.name || '' } : null;
                allItems[id] = {
                    name: item.name,
                    price: String(item.price),
                    url: `https://jp.mercari.com/item/${id}`,
                    image: (item.thumbnails && item.thumbnails[0]) || '',
                    created: item.created || null,
                    brand, category,
                    _page: page + 1,
                };
            });

            const cnt = Object.keys(allItems).length;
            if (ctx) updateStatus('[' + ctx.idx + '/' + ctx.total + '] ' + ctx.name + ' p' + (page + 1) + ': ' + cnt + '件（' + (sortLabel || '⚠並び順の指定なし') + '）');

            const nextToken = (data.meta && data.meta.nextPageToken) || data.nextPageToken || '';
            if (!nextToken || (data.items || []).length === 0) break;
            pageToken = nextToken;
            await sleep(300);
        }
        return allItems;
    }

    // 2026-11-03追加：売り切れページを上限なし（に近い）で深堀りし、①list.json基準での
    // 仕入れ対象率②同一型番のリピート出現③新型番候補、を調べる一回限りの分析ツール。
    // 通常のリサーチ（仕入れ候補を実際に買う）とは目的が違うので、hitsシートには保存しない
    // （dry_run=trueでサーバーに照合だけさせる。server.py側の対応はコメント参照）。
    // 「無制限」は安全上あり得ないため、十分大きい値を保険の上限として置く
    // （ここに達したら「本当に上限無しで深掘りできた」という情報自体が成果になる）。
    const DEEP_SCAN_MAX_PAGES   = 500;   // 500p×120件 = 最大60,000件
    const DEEP_SCAN_BATCH_PAGES = 10;    // 10pごと(最大1,200件)にサーバーへdry_run照合し、溜め込みすぎない

    async function runDeepScan(mfrUrl, makerName) {
        let tpl = _getSharedTpl();
        if (!tpl) { updateStatus('[深堀り分析] テンプレート未取得。Mercariの検索ページを開いた状態で再試行してください。'); return; }

        const sp = new URLSearchParams(new URL(mfrUrl).search);
        const keyword        = sp.get('keyword') || '';
        const excludeKeyword = sp.get('exclude_keyword') || '';
        const brandId        = sp.get('brand_id');
        const statusMap = { sold_out: 'STATUS_SOLD_OUT', on_sale: 'STATUS_ON_SALE' };
        const apiStatus = statusMap[sp.get('status') || 'sold_out'] || 'STATUS_SOLD_OUT';

        const sessionId   = new Date().toISOString().replace(/[:.]/g, '-'); // 後からClaudeが読む生データファイル名に使う
        let pageToken     = '';
        const seenIds     = new Set();
        let pending        = [];   // まだサーバー照合していない分
        let totalItems     = 0;
        let totalMatches   = 0;
        let totalNewCands  = 0;
        const modelCount   = new Map(); // 型番 → 仕入れ対象としてのヒット回数
        let pagesFetched    = 0;
        let stoppedByError  = '';

        async function flushBatch() {
            if (pending.length === 0) return;
            const itemList = pending;
            pending = [];
            const result = await new Promise(resolve => {
                GM_xmlhttpRequest({
                    method: 'POST', url: SERVER_URL,
                    headers: { 'Content-Type': 'application/json' },
                    data: JSON.stringify({ items: itemList, maker: makerName, dry_run: true, deep_scan_session: sessionId }),
                    timeout: 120000,
                    onload:  res => { try { resolve(JSON.parse(res.responseText)); } catch(e) { resolve({}); } },
                    ontimeout: () => resolve({}),
                    onerror:   () => resolve({ _serverDown: true }),
                });
            });
            if (result._serverDown) throw new Error('サーバー未起動');
            totalMatches  += (result.matches || []).length;
            totalNewCands += result.new_candidates_count || 0;
            (result.matches || []).forEach(m => {
                modelCount.set(m.model, (modelCount.get(m.model) || 0) + 1);
            });
        }

        updateStatus(`[深堀り分析] ${makerName} 売り切れページを読み込み中...`);

        // 2026-11-03追加：他の巡回系（クローラーリサーチ等）と同じ「テンプレート失効
        // 検知→削除→再取得→同じページをリトライ」の回復ロジック。これが無いと、
        // 長時間動くこの深堀り分析は一度テンプレートが古くなっただけで即座に
        // HTTP 401で全滅する（実機で発生・エレコムの後にアイ・オー・データで発覚）。
        let tplRetryCount = 0;

        for (let page = 0; page < DEEP_SCAN_MAX_PAGES; page++) {
            if (!running) break;
            const bodyObj = JSON.parse(tpl.body);
            const sc = bodyObj.searchCondition = bodyObj.searchCondition || {};
            sc.keyword = keyword;
            sc.excludeKeyword = excludeKeyword;
            sc.status = [apiStatus];
            const priceMin = sp.get('price_min') ? Number(sp.get('price_min')) : null;
            const priceMax = sp.get('price_max') ? Number(sp.get('price_max')) : null;
            if (priceMin != null) sc.priceMin = priceMin; else delete sc.priceMin;
            if (priceMax != null) sc.priceMax = priceMax; else delete sc.priceMax;
            if (brandId) { sc.brandId = [parseInt(brandId)]; } else { delete sc.brandId; }
            if (sp.get('item_condition_id')) sc.itemConditionId = sp.get('item_condition_id').split(',').map(Number);
            if (sp.get('shipping_payer_id')) sc.shippingPayerId = sp.get('shipping_payer_id').split(',').map(Number);
            bodyObj.pageToken = pageToken;
            bodyObj.pageSize  = 120;

            const ctrl  = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 15000);
            let data;
            try {
                const res = await fetch(tpl.url, {
                    method: tpl.method, headers: tpl.headers, credentials: 'include',
                    body: JSON.stringify(bodyObj), signal: ctrl.signal,
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                data = await res.json();  // 2026-11-29：本文受信までタイマーを効かせる（上のfetchCheckerItemsと同じ修正）
                clearTimeout(timer);
            } catch(e) {
                clearTimeout(timer);
                if (/HTTP 4/.test(e.message) || e.message === 'NO_TEMPLATE') {
                    updateStatus(`[深堀り分析] ${makerName} p${page + 1} テンプレート失効 → 再取得中...`);
                    _uw.localStorage.removeItem(_SHARED_TPL_KEY);
                    GM_openInTab(SEED_SEARCH_URL, { active: false });
                    await waitForTemplate(20000);
                    const freshTpl = _getSharedTpl();
                    if (freshTpl && tplRetryCount < 3) {
                        tpl = freshTpl;
                        tplRetryCount++;
                        page--;
                        await sleep(1000);
                        continue;
                    }
                    stoppedByError = freshTpl ? `同じページでテンプレート再取得後も${tplRetryCount}回連続失敗` : 'テンプレート再取得失敗';
                    break;
                }
                stoppedByError = e.message;
                break;
            }
            tplRetryCount = 0;
            pagesFetched = page + 1;

            const pageItems = (data.items || []).filter(item => {
                const id = item.id || item.itemId;
                return id && item.name && item.price != null && !(item.auction && item.auction.bidDeadline);
            });
            pageItems.forEach(item => {
                const id = item.id || item.itemId;
                if (seenIds.has(id)) return;
                seenIds.add(id);
                totalItems++;
                pending.push({
                    name: item.name, price: String(item.price),
                    url: `https://jp.mercari.com/item/${id}`,
                    image: (item.thumbnails && item.thumbnails[0]) || '',
                    created: item.created || null,
                });
            });

            updateStatus(`[深堀り分析] ${makerName} p${pagesFetched} 収集${totalItems}件 仕入対象${totalMatches}件（照合中…）`);

            if (page % DEEP_SCAN_BATCH_PAGES === DEEP_SCAN_BATCH_PAGES - 1) {
                try { await flushBatch(); } catch(e) { stoppedByError = e.message; break; }
                updateStatus(`[深堀り分析] ${makerName} p${pagesFetched} 収集${totalItems}件 仕入対象${totalMatches}件`);
            }

            const nextToken = (data.meta && data.meta.nextPageToken) || data.nextPageToken || '';
            if (!nextToken || pageItems.length === 0) break;
            pageToken = nextToken;
            await sleep(300);
        }

        try { await flushBatch(); } catch(e) { if (!stoppedByError) stoppedByError = e.message; }

        const repeatModels = [...modelCount.entries()]
            .filter(([, n]) => n >= 2)
            .sort((a, b) => b[1] - a[1]);

        const endReason = stoppedByError ? `エラーで中断: ${stoppedByError}`
            : !running ? '中止ボタンで中断'
            : pagesFetched >= DEEP_SCAN_MAX_PAGES ? `上限${DEEP_SCAN_MAX_PAGES}ページに到達（本当に打ち止めか未確認）`
            : '新着/重複切れで自然終了（これ以上は無い）';

        // 最終サマリもJSONLに残す（Claudeが後で読む用。生データのバッチとは別にmeta行として送る）
        await new Promise(resolve => {
            GM_xmlhttpRequest({
                method: 'POST', url: SERVER_URL,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({
                    items: [], maker: makerName, dry_run: true, deep_scan_session: sessionId,
                    meta: {
                        maker: makerName, mfrUrl, endReason, pagesFetched, totalItems, totalMatches, totalNewCands,
                        repeatModels: [...modelCount.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]),
                    },
                }),
                timeout: 30000,
                onload: () => resolve(), ontimeout: () => resolve(), onerror: () => resolve(),
            });
        });

        const summaryLines = [
            `=== 深堀り分析: ${makerName}（売り切れ） ===`,
            `終了理由: ${endReason}`,
            `到達ページ数: ${pagesFetched}（最大${pagesFetched * 120}件相当）`,
            `収集件数: ${totalItems}件`,
            `list.json基準で仕入れ対象: ${totalMatches}件`,
            `うち同一型番が2回以上出現（リピート型番）: ${repeatModels.length}種類`,
            ...repeatModels.slice(0, 20).map(([m, n]) => `  ${m}: ${n}回`),
            `新規型番候補（list.json未収録・収集済み）: ${totalNewCands}件`,
        ];
        const summary = summaryLines.join('\n');
        console.log(summary);
        updateStatus(summary);
        return {
            makerName, endReason, pagesFetched, totalItems, totalMatches, totalNewCands,
            repeatModels, summary,
        };
    }

    function startDeepScan() {
        const makerName = prompt('深堀り分析するメーカー名を入力（manufacturersシートの表記と一致させる）', 'エレコム');
        if (!makerName) return;
        running = true;
        setRunningUI(true);
        updateStatus(`[深堀り分析] ${makerName} のURLを検索中...`);
        getManufacturersDynamic().then(({ mfrs }) => {
            const mfr = mfrs.find(m => m.name === makerName.trim());
            if (!mfr) {
                alert(`manufacturersシートに「${makerName}」が見つかりません`);
                running = false; setRunningUI(false);
                return;
            }
            if (!mfr.crawl_url) {
                alert(`「${makerName}」は売り切れ用URL（F列）が未設定です`);
                running = false; setRunningUI(false);
                return;
            }
            return runDeepScan(mfr.crawl_url, makerName.trim());
        }).then(result => {
            if (result) alert(result.summary);
        }).catch(e => {
            alert(`メーカーリスト取得失敗: ${e.message}`);
        }).finally(() => {
            running = false; setRunningUI(false);
        });
    }

    // 2026-11-03追加：1社ずつ手動で名前を入れ直すのが手間なため、グループ指定で
    // 複数メーカーを自動で順番に（1社完了→次の社、を繰り返す）深堀り分析する。
    // runDeepScan自体は並列化しない（Mercari API・サーバー側の照合に同時負荷を
    // かけないため、既存のクローラーリサーチ等と同じ「順次処理」方針を踏襲）。
    async function startDeepScanMulti() {
        const groupInput = prompt(
            '深堀り分析する対象グループを入力（例: A / A,B / ALL=F列URL設定済み全社）\n' +
            '1社ずつ自動で順番に実行します（並列ではありません）。',
            'ALL',
        );
        if (!groupInput) return;
        const isAll = groupInput.trim().toUpperCase() === 'ALL';
        const groups = isAll ? null : groupInput.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);

        // 2026-11-03追加：グループ内で既に個別実行済みのメーカーを除外できるように。
        // グループ分けが粗いと「1社だけ既にやった」という理由でグループ全体を
        // 回避せざるを得なくなるため。
        const excludeInput = prompt(
            '除外するメーカー名があればカンマ区切りで入力（既に個別実行済み等・空欄でなし）',
            '',
        );
        const excludeNames = (excludeInput || '').split(',').map(s => s.trim()).filter(Boolean);

        running = true;
        setRunningUI(true);
        updateStatus('[深堀り分析（複数）] メーカーリストを取得中...');
        let mfrs, categories;
        try {
            ({ mfrs, categories } = await getManufacturersDynamic());
        } catch (e) {
            alert(`メーカーリスト取得失敗: ${e.message}`);
            running = false; setRunningUI(false);
            return;
        }
        // 2026-11-03修正：「カテゴリAV」等の名前付きグループはmfrsとは別のcategories
        // 配列に分類される実装になっており、ここで合流させないとグループ指定で
        // 一切ヒットしなかった（深堀り分析にはisCategoryUrlによるページ深度上限の
        // 区別は不要なため、両方を同じ候補として扱って良い）。
        const allTargets = [...mfrs, ...(categories || [])];
        // 2026-11-03追加：「カテゴリ」とだけ入力すれば「カテゴリAV」「カテゴリPC」等の
        // 名前付きカテゴリグループ全部にまとめてマッチするようにする（1つずつ列挙する手間を省く）。
        const groupMatches = (groupValue) => {
            const g = (groupValue || '').toUpperCase();
            return groups.some(s => s === 'カテゴリ' ? g.indexOf('カテゴリ') === 0 : s === g);
        };
        const targets = allTargets.filter(m =>
            m.crawl_url &&
            (isAll || groupMatches(m.group)) &&
            !excludeNames.includes(m.name),
        );
        if (targets.length === 0) {
            alert('対象メーカーが見つかりません（F列に売り切れ用URLが設定されているメーカーのみ対象です）');
            running = false; setRunningUI(false);
            return;
        }
        const ok = confirm(
            `${targets.length}社を1社ずつ順番に深堀り分析します。\n` +
            `1社あたり数分〜十数分かかるため、全体では長時間（${targets.length}社×数分〜）になります。\n` +
            `続行しますか？（「中止」ボタンでいつでも中断できます）`,
        );
        if (!ok) { running = false; setRunningUI(false); return; }

        const results = [];
        for (let i = 0; i < targets.length; i++) {
            if (!running) break;
            const mfr = targets[i];
            updateStatus(`[深堀り分析（複数） ${i + 1}/${targets.length}] ${mfr.name} 実行中...`);
            try {
                const result = await runDeepScan(mfr.crawl_url, mfr.name);
                results.push(result);
            } catch (e) {
                results.push({ makerName: mfr.name, endReason: `エラー: ${e.message}`, totalItems: 0, totalMatches: 0, totalNewCands: 0 });
            }
        }

        const grandTotal = results.reduce((acc, r) => ({
            items: acc.items + (r.totalItems || 0),
            matches: acc.matches + (r.totalMatches || 0),
            newCands: acc.newCands + (r.totalNewCands || 0),
        }), { items: 0, matches: 0, newCands: 0 });

        const summaryLines = [
            `=== 深堀り分析（複数メーカー） 完了 ===`,
            `対象: ${results.length}/${targets.length}社（${running ? '全て完了' : '中止ボタンで中断'}）`,
            `合計収集: ${grandTotal.items}件 / 仕入れ対象: ${grandTotal.matches}件 / 新規型番候補: ${grandTotal.newCands}件`,
            '',
            ...results.map(r => `${r.makerName}: 収集${r.totalItems}件 仕入対象${r.totalMatches}件 新規${r.totalNewCands}件（${r.endReason}）`),
        ];
        const summary = summaryLines.join('\n');
        console.log(summary);
        alert(summary);

        running = false; setRunningUI(false);
    }

    // 自動起動（?auto_research=）経由だった場合、クローラーリサーチがどのルート（正常完了・
    // テンプレート再取得失敗・エラー連続3回）で終わってもヤフーフリマへ自動で連鎖する。
    // 以前はメルカリ→発掘リサーチの直接チェーンだったが、「メルカリとヤフーフリマの両方を
    // 仕掛けて寝る」という使い方に対応するため、発掘リサーチの代わりにヤフーフリマの
    // クローラーリサーチへ繋ぐように変更した（2026-09-30。発掘リサーチは時間がかかりすぎる
    // という理由で自動連鎖からは除外。手動で使う分には従来通り?start_desc=ALLで起動可能）。
    // localStorageはオリジンごとに独立しているため、ここから先はURLクエリ文字列
    // （auto_research=ALL）だけで「自動実行してね」という意思をヤフーフリマ側へ伝える。
    // ヤフーフリマ側（paypay_asin_checker.user.js）が完了した後は、そこで連鎖は終わり
    // （入念調査はどちらの完了イベントでも動くデバウンス方式で別途自動的に起動する）。
    function chainToPayPayIfAuto() {
        if (localStorage.getItem('autoResearch') === 'true') {
            localStorage.removeItem('autoResearch');
            localStorage.removeItem(AR_RETRY_KEY);
            updateStatus('→ ヤフーフリマのリサーチへ自動移行中...');
            setTimeout(() => {
                window.location.href = 'https://paypayfleamarket.yahoo.co.jp/?auto_research=ALL';
            }, 3000);
            return true;
        }
        return false;
    }

    // 2026-10-15追加：テンプレート再取得失敗・エラー連続3回などで自動リサーチが
    // 途中終了した場合、今までは気づかない限り復旧手段が無かった（10/7・10/14で
    // 実際に発生、詳細は[[project_resale]]参照）。自動実行(?auto_research=)の時だけ、
    // 残りの件数から1回だけ自動で再開を試みる安全網。手動実行時は邪魔になるため動かさない。
    // 2026-12-05変更：12/4夜、ネット不調で「Failed to fetch」が3回続き229/315社で終了→10秒後の
    // 自動再開もネットが戻っておらず4社進んだだけで再び終了し、【構造2】約80社が未巡回だった。
    // 一時的な通信切れをやり過ごすため、5分待ってから再開する。最大3回まで（無限ループ防止）。
    // 2026-12-10変更（v3.99）：12/9夜は回線の短い切断が数分おきに続き、再開のたびに数社ずつ
    // 進んでいた（55→82→86→89社）のに「3回」を使い切って89/315社で終了した。前回の再開より
    // 先へ進んでいれば回数を1に戻す。ただし無限ループ防止に、1回の巡回での再開は合計12回まで。
    const AR_RETRY_KEY = 'arAutoRetryState';
    const AR_RETRY_MAX = 3;
    const AR_RETRY_TOTAL_MAX = 12;
    const AR_RETRY_WAIT_MS = 5 * 60 * 1000;
    function scheduleAutoRetry(groupLabel, resumeFrom, targetLen) {
        if (localStorage.getItem('autoResearch') !== 'true') return false;
        const prev = JSON.parse(localStorage.getItem(AR_RETRY_KEY) || 'null');
        const same = prev && prev.group === groupLabel;
        const progressed = same && resumeFrom > (prev.resumeFrom || 0);
        const attempt = !same ? 1 : (progressed ? 1 : prev.attempt + 1);
        const total = same ? (prev.total || prev.attempt || 0) + 1 : 1;
        if (attempt > AR_RETRY_MAX || total > AR_RETRY_TOTAL_MAX) {
            localStorage.removeItem(AR_RETRY_KEY);
            return false;
        }
        localStorage.setItem(AR_RETRY_KEY, JSON.stringify({ group: groupLabel, resumeFrom, attempt, total }));
        const resumeAt = new Date(Date.now() + AR_RETRY_WAIT_MS);
        const hhmm = `${String(resumeAt.getHours()).padStart(2, '0')}:${String(resumeAt.getMinutes()).padStart(2, '0')}`;
        updateStatus(`${resumeFrom}/${targetLen}件まで完了 → 通信の回復を待って ${hhmm} に自動で再開します（自動リトライ${attempt}/${AR_RETRY_MAX}回目）`);
        postTiming({ type: 'retry_wait', group: groupLabel, resume_from: resumeFrom, attempt, wait_ms: AR_RETRY_WAIT_MS });
        setTimeout(() => {
            window.location.href = 'https://jp.mercari.com/?auto_research=' + encodeURIComponent(groupLabel);
        }, AR_RETRY_WAIT_MS);
        return true;
    }

    // 「未開封」で絞り込む場合、URLのkeywordパラメータを強制的に上書きする。
    // メルカリの検索キーワードはタイトルだけでなく商品説明文も対象になるため、
    // タイトルに書いていない「隠れ未開封品」も拾える（2026-08-17追加）
    function withUnopenedKeyword(url) {
        const u = new URL(url);
        u.searchParams.set('keyword', '未開封');
        return u.toString();
    }

    async function runBatchFetch(mfrs, selected, unopenedOnly, resumeFrom) {
        resumeFrom = resumeFrom || 0;
        const targets = selected.map(s => s.toUpperCase());
        // 2026-09-07修正：呼び出し元(showGroupPicker・auto_research)で既にメーカー+
        // カテゴリを結合済みのリストを渡すようにしたため、ここでの再結合は不要になった。
        const allMfrs = mfrs;
        // 2026-10-15：optIn自体を廃止したため、ALLには全メーカー・カテゴリが含まれる
        // （以前は文字通りの「ALL」の時だけ「カテゴリ〜」群を除外していた。グループ名を
        // 列挙して渡す一気通貫バッチはもともと右側の分岐なので、この変更の影響は受けない）。
        const filtered = targets.includes('ALL') ? allMfrs.filter(m => !m.optIn) : allMfrs.filter(m => targets.includes((m.group || '').toUpperCase()));
        if (filtered.length === 0) { updateStatus('対象なし'); return; }
        crawlActive = true;  // 2026-12-07：巡回中はタブを離れる前に確認を出す（v3.98）
        // 夜の自動開始では画面を一度もクリックしていないため、Chromeが上の確認を出さないことがある。
        // タブの名前を変えて「このタブは使わない」と見て分かるようにする（終われば元に戻す）。
        if (!document.title.startsWith(CRAWL_TITLE)) document.title = CRAWL_TITLE + document.title;

        running = true;
        setRunningUI(true);

        // ===== テンプレート自動取得 =====
        if (!_getSharedTpl()) {
            updateStatus('テンプレート取得中... 最大20秒待機');
            GM_openInTab(SEED_SEARCH_URL, { active: false });
            if (!(await waitForTemplate(20000))) {
                updateStatus('テンプレート取得失敗 → 中断（リアルタイムリサーチを起動してから再試行）');
                running = false; setRunningUI(false); return;
            }
        }

        let errors = 0;
        let tplRetryIndex = -1, tplRetryCount = 0;  // テンプレート再取得ループの同一件数カウント（無限ループ防止）
        const batchStart = Date.now();
        const groupLabel = selected.join(',');
        let totalCollected = 0, totalMatched = 0, totalHits = 0, totalNewCands = 0;
        // 2026-10-15追加：以前は完了報告のtotalに常にfiltered.length（予定件数）を送っていたため、
        // 途中で抜けても「318社 完了」と表示され、早期終了に気づけなかった（10/14夜の巡回は
        // 実際には238社目のキーボードで止まり、構造2の残り80件が丸ごと未巡回だったのに、
        // ログ上は318社完了に見えていた。10/07の「402社 0分10秒 収集0」も同じ見え方）。
        // さらに終了理由（テンプレート再取得失敗・エラー連続・中止ボタン）は画面の
        // ステータス表示にしか出ず、サーバーログに残らないため後から原因を特定できなかった。
        // 実際に取得→照合まで終えた件数・予定件数・終了理由をすべて完了報告に載せる。
        let completed = resumeFrom;  // 取得→照合まで終わった件数（エラーで飛ばした分は含まない）
        let skippedErrors = 0;   // エラーで飛ばした件数（連続3回未満で回復した分も含む）
        const postEnd = (reason, detail) => postTiming({
            type: 'end', group: groupLabel, total: completed, target: filtered.length,
            reason, detail: detail || '', skipped: skippedErrors,
            elapsed_ms: Date.now() - batchStart,
            collected: totalCollected, matched: totalMatched,
            hits: totalHits, new_candidates: totalNewCands,
        });
        postTiming({ type: 'start', group: groupLabel, total: filtered.length, resume_from: resumeFrom || undefined });

        for (let i = resumeFrom; i < filtered.length; i++) {
            if (!running) break;
            const mfr = filtered[i];
            const name = mfr.name || mfr;
            let url = mfr.url || `https://jp.mercari.com/search?keyword=${encodeURIComponent(name)}&${BATCH_CONDITIONS}`;
            if (unopenedOnly) url = withUnopenedKeyword(url);
            updateStatus(`[${i+1}/${filtered.length}] ${name} fetch中...`);

            const mfrStart = Date.now();
            try {
                // 2026-11-29：1社の取得全体にも5分の上限（通常は最大20ページで約40秒）。想定外の
                // 待ちが起きても、エラー扱いで次の社へ進む（黙って止まるのを防ぐ最後の安全網）。
                items = await Promise.race([
                    fetchCheckerItems(url, { name, idx: i + 1, total: filtered.length, group: mfr.group }),
                    new Promise((_, rej) => setTimeout(() => rej(new Error('取得が5分以上終わらない')), 300000)),
                ]);
                errors = 0;
                const itemList = Object.values(items);
                updateStatus(`[${i+1}/${filtered.length}] ${name} ${itemList.length}件 → 照合中`);
                totalCollected += itemList.length;
                const result = await new Promise(resolve => sendToServer(itemList, resolve, { maker: name, unopened: unopenedOnly }));
                if (result._serverDown) throw new Error('サーバー未起動');
                totalMatched  += result.n_model_match || 0;
                totalHits     += (result.matches || []).length;
                totalNewCands += result.new_candidates_count || 0;
                postTiming({ type: 'mfr', name, group: mfr.group, elapsed_ms: Date.now() - mfrStart, item_count: itemList.length, matched: result.n_model_match || 0, hits: (result.matches || []).length, new_cands: result.new_candidates_count || 0 });
                completed++;
                await sleep(500);
            } catch(e) {
                if (/HTTP 4/.test(e.message) || e.message === 'NO_TEMPLATE') {
                    updateStatus(`[${i+1}/${filtered.length}] ${name} テンプレート更新中...`);
                    _uw.localStorage.removeItem(_SHARED_TPL_KEY);
                    GM_openInTab(SEED_SEARCH_URL, { active: false });
                    await waitForTemplate(20000);
                    if (_getSharedTpl()) {
                        // テンプレート自体の再取得は成功しても、同じ件で再度HTTP 4xxに
                        // なるケース（レート制限等）があり、その場合i--が無限に繰り返される
                        // おそれがあった。同一indexでの再取得成功が3回続いたら諦めて中断する。
                        tplRetryCount = (i === tplRetryIndex) ? tplRetryCount + 1 : 1;
                        tplRetryIndex = i;
                        if (tplRetryCount < 3) {
                            i--;
                            await sleep(1000);
                            continue;
                        }
                        updateStatus(`${name}で再取得後も3回連続失敗 → 中断（${completed}/${filtered.length}件で終了）`);
                        await postEnd('同一件でテンプレート再取得後も3回連続失敗', `${i+1}件目 ${name} で ${e.message}`);
                        running = false; setRunningUI(false);
                        if (!scheduleAutoRetry(groupLabel, completed, filtered.length)) chainToPayPayIfAuto();
                        return;
                    }
                    updateStatus(`テンプレート再取得失敗 → 中断（${completed}/${filtered.length}件で終了）`);
                    await postEnd('テンプレート再取得失敗', `${i+1}件目 ${name} で ${e.message}`);
                    running = false; setRunningUI(false);
                    if (!scheduleAutoRetry(groupLabel, completed, filtered.length)) chainToPayPayIfAuto();
                    return;
                }
                errors++;
                skippedErrors++;
                updateStatus(`[${i+1}/${filtered.length}] ${name} エラー(${errors}): ${e.message}`);
                if (errors >= 3) {
                    updateStatus(`エラー連続${errors}回 → 再試行してください: ${e.message}`);
                    await postEnd(`エラー連続${errors}回`, `${i+1}件目 ${name} で ${e.message}`);
                    await sleep(2000);
                    running = false;
                    setRunningUI(false);
                    if (!scheduleAutoRetry(groupLabel, completed, filtered.length)) chainToPayPayIfAuto();
                    return;
                }
                await sleep(2000);
            }
        }

        // ループを抜けた時点でrunningがfalseなら、中止ボタンでbreakしたということ
        // （それ以外でループ途中に抜ける経路は上の3つのreturnだけ）。
        const stoppedByUser = !running;
        await postEnd(stoppedByUser ? '中止ボタン' : '完走');
        localStorage.removeItem(AR_RETRY_KEY);  // 完走または中止ボタン＝正常終了なので自動リトライ状態は不要
        await sleep(2000);
        running = false;
        setRunningUI(false);
        updateStatus(`クローラーリサーチ${stoppedByUser ? '中止' : '完了'} ${completed}/${filtered.length}件`);
        chainToPayPayIfAuto();
    }

    // ========== リピート検索 ==========
    // 2026-11-08新設：確定済み型番（リピートリスト＋過去仕入れ実績、または
    // search_queueシートに貼った指定リスト）を1件ずつメルカリキーワード検索にかけ、
    // ヒットがあればhitsシートに[リピート検索]タグ付きで記録する（Amacari側はRSタブ
    // で拾う）。クローラーリサーチ(runBatchFetch)と同じfetchCheckerItems/テンプレート
    // 方式をそのまま使い、止めるまで回り続ける（止めるボタンは共用のstopBtn）。
    async function runRepeatSearch(modelList) {
        running = true;
        setRunningUI(true);

        if (!_getSharedTpl()) {
            updateStatus('テンプレート取得中... 最大20秒待機');
            GM_openInTab(SEED_SEARCH_URL, { active: false });
            if (!(await waitForTemplate(20000))) {
                updateStatus('テンプレート取得失敗 → 中断（リアルタイムリサーチを起動してから再試行）');
                running = false; setRunningUI(false); return;
            }
        }

        let errors = 0;
        let completed = 0;
        let totalHits = 0;
        // 2026-11-08追加：テンプレート失効（HTTP 401等）時の自動再取得カウンタ。
        // runBatchFetchと同じ仕組み（同一indexで3回連続失敗したら諦める）。
        let tplRetryIndex = -1, tplRetryCount = 0;
        const batchStart = Date.now();

        for (let i = 0; i < modelList.length; i++) {
            if (!running) break;
            const model = modelList[i];
            const url = `https://jp.mercari.com/search?keyword=${encodeURIComponent(model)}&status=on_sale&item_condition_id=1&shipping_payer_id=2`;
            updateStatus(`[リピート検索 ${i + 1}/${modelList.length}] ${model} fetch中...`);
            try {
                const fetched = await fetchCheckerItems(url, { name: model, idx: i + 1, total: modelList.length });
                errors = 0;
                // [リピート検索]タグを付けて送る（Amacari側のRSタブはこのタグで判別・
                // ARタブはこのタグを明示的に除外するようCode.gs側で対応済み）。
                const itemList = Object.values(fetched).map(it => Object.assign({}, it, {
                    name: '[リピート検索] ' + it.name,
                }));
                if (itemList.length > 0) {
                    const result = await new Promise(resolve => sendToServer(itemList, resolve, { maker: 'リピート検索:' + model }));
                    if (result._serverDown) throw new Error('サーバー未起動');
                    totalHits += (result.matches || []).length;
                }
                completed++;
                await sleep(500);
            } catch (e) {
                // 2026-11-08追加：共有テンプレートが失効している（HTTP 4xx・NO_TEMPLATE）場合は
                // 単純なエラーカウントではなく、テンプレートを捨てて裏タブで再取得してから
                // 同じ型番をリトライする（runBatchFetchと同じ復旧ロジック）。これが無いと、
                // テンプレートが古いまま5回連続失敗して即中断していた（修正前の実害）。
                if (/HTTP 4/.test(e.message) || e.message === 'NO_TEMPLATE') {
                    updateStatus(`[リピート検索 ${i + 1}/${modelList.length}] ${model} テンプレート更新中...`);
                    _uw.localStorage.removeItem(_SHARED_TPL_KEY);
                    GM_openInTab(SEED_SEARCH_URL, { active: false });
                    await waitForTemplate(20000);
                    if (_getSharedTpl()) {
                        tplRetryCount = (i === tplRetryIndex) ? tplRetryCount + 1 : 1;
                        tplRetryIndex = i;
                        if (tplRetryCount < 3) {
                            i--;
                            await sleep(1000);
                            continue;
                        }
                    }
                    updateStatus(`${model}でテンプレート再取得後も失敗 → 中断（${completed}/${modelList.length}件で終了・ヒット${totalHits}件）`);
                    running = false; setRunningUI(false); return;
                }
                errors++;
                updateStatus(`[リピート検索 ${i + 1}/${modelList.length}] ${model} エラー(${errors}): ${e.message}`);
                if (errors >= 5) {
                    updateStatus(`エラー連続${errors}回 → 中断（${completed}/${modelList.length}件で終了・ヒット${totalHits}件）`);
                    running = false; setRunningUI(false); return;
                }
                await sleep(2000);
            }
        }

        const stoppedByUser = !running;
        running = false;
        setRunningUI(false);
        const elapsedMin = Math.round((Date.now() - batchStart) / 60000);
        updateStatus(`リピート検索${stoppedByUser ? '中止' : '完了'} ${completed}/${modelList.length}件・ヒット${totalHits}件・${elapsedMin}分`);
    }

    repeatSearchBtn.addEventListener('click', () => {
        const mode = prompt('リピート検索\n1 = 全件（リピートリスト＋過去仕入れ実績）\n2 = 指定（search_queueシートに貼ったリストのみ）', '1');
        if (mode === null) return;
        const endpoint = mode.trim() === '2' ? '/get-search-queue' : '/get-repeat-search-list';
        updateStatus('型番リスト取得中...');
        GM_xmlhttpRequest({
            method: 'GET',
            url: 'http://localhost:8766' + endpoint,
            timeout: 30000,
            onload: res => {
                try {
                    const data = JSON.parse(res.responseText);
                    const models = data.models || [];
                    if (models.length === 0) {
                        updateStatus(mode.trim() === '2' ? 'search_queueシートが空です' : 'リストが空です');
                        return;
                    }
                    runRepeatSearch(models);
                } catch (e) {
                    updateStatus('型番リストの取得に失敗しました');
                }
            },
            ontimeout: () => { updateStatus('型番リスト取得タイムアウト'); },
            onerror:   () => { updateStatus('サーバー未起動（0_サーバー起動.batを実行してください）'); },
        });
    });

    // ========== リピート検索（高速・実験版） ==========
    // 2026-11-08追加：安定版runRepeatSearch()は1モデルずつ逐次フェッチ→逐次サーバー送信
    // だったため（実測：3252件で約6.5時間・平均7.6秒/件）、複数モデルを並列フェッチし、
    // まとめて1回のサーバー送信にすることで短縮できないか試す実験版。
    // リスクとして、メルカリ側のテンプレート（認証情報）はタブ全体で1つを共有しているため、
    // 同時に複数リクエストを投げても安定版と同じ仕組みがそのまま使える一方、並列数を
    // 上げすぎるとメルカリ側のレート制限に引っかかる可能性がある（未検証のため小さい値から
    // 試す）。失敗してもrunRepeatSearch()（安定版ボタン）は一切変更していないので、
    // そちらに切り替えればいつでも元の動作に戻せる。
    const RS_FAST_CONCURRENCY = 5;
    const RS_FAST_BATCH_SLEEP_MS = 400;

    async function runRepeatSearchFast(modelList, concurrency) {
        concurrency = concurrency || RS_FAST_CONCURRENCY;
        running = true;
        setRunningUI(true);

        if (!_getSharedTpl()) {
            updateStatus('テンプレート取得中... 最大20秒待機');
            GM_openInTab(SEED_SEARCH_URL, { active: false });
            if (!(await waitForTemplate(20000))) {
                updateStatus('テンプレート取得失敗 → 中断（リアルタイムリサーチを起動してから再試行）');
                running = false; setRunningUI(false); return;
            }
        }

        let completed = 0;
        let totalHits = 0;
        let consecutiveBatchErrors = 0;
        // 2026-11-09追加：テンプレート失効(HTTP 401等)時の自動再取得。安定版(runRepeatSearch)
        // には2026-11-08に同種の修正が入っていたが高速版は漏れており、テンプレート失効時に
        // 「バッチ全滅3回連続」で復旧せず即中断していた（実機で約1時間おきに発生・ヒット0件停止）。
        let tplRetryIndex = -1, tplRetryCount = 0;
        const batchStart = Date.now();

        for (let i = 0; i < modelList.length; i += concurrency) {
            if (!running) break;
            const batch = modelList.slice(i, i + concurrency);
            updateStatus(`[高速リピート検索 ${i + 1}〜${Math.min(i + concurrency, modelList.length)}/${modelList.length}] 並列fetch中(同時${concurrency}件)...`);

            const results = await Promise.allSettled(batch.map(model => {
                const url = `https://jp.mercari.com/search?keyword=${encodeURIComponent(model)}&status=on_sale&item_condition_id=1&shipping_payer_id=2`;
                return fetchCheckerItems(url, { name: model, idx: 0, total: 0, group: 'RS_FAST' });
            }));

            let combinedItems = [];
            let batchErrors = 0;
            let tplExpired = false;
            results.forEach(r => {
                if (r.status === 'fulfilled') {
                    completed++;
                    const itemList = Object.values(r.value).map(it => Object.assign({}, it, {
                        name: '[リピート検索] ' + it.name,
                    }));
                    combinedItems = combinedItems.concat(itemList);
                } else {
                    batchErrors++;
                    const msg = (r.reason && r.reason.message) || '';
                    if (/HTTP 4/.test(msg) || msg === 'NO_TEMPLATE') tplExpired = true;
                }
            });

            if (batchErrors === batch.length && tplExpired) {
                updateStatus(`[高速リピート検索 ${i + 1}〜${Math.min(i + concurrency, modelList.length)}/${modelList.length}] テンプレート更新中...`);
                _uw.localStorage.removeItem(_SHARED_TPL_KEY);
                GM_openInTab(SEED_SEARCH_URL, { active: false });
                await waitForTemplate(20000);
                if (_getSharedTpl()) {
                    tplRetryCount = (i === tplRetryIndex) ? tplRetryCount + 1 : 1;
                    tplRetryIndex = i;
                    if (tplRetryCount < 3) {
                        i -= concurrency;
                        await sleep(1000);
                        continue;
                    }
                }
                updateStatus(`テンプレート再取得後も失敗 → 中断（${completed}/${modelList.length}件で終了・ヒット${totalHits}件）`);
                running = false; setRunningUI(false); return;
            }

            if (combinedItems.length > 0) {
                try {
                    const result = await new Promise(resolve => sendToServer(combinedItems, resolve, { maker: 'リピート検索(高速):' + batch.join(',') }));
                    if (result._serverDown) throw new Error('サーバー未起動');
                    totalHits += (result.matches || []).length;
                } catch (e) {
                    updateStatus(`サーバー送信エラー: ${e.message}`);
                }
            }

            if (batchErrors === batch.length) {
                consecutiveBatchErrors++;
                if (consecutiveBatchErrors >= 3) {
                    updateStatus(`バッチ全滅が${consecutiveBatchErrors}回連続 → 中断（${completed}/${modelList.length}件で終了・ヒット${totalHits}件）`);
                    running = false; setRunningUI(false); return;
                }
            } else {
                consecutiveBatchErrors = 0;
            }

            await sleep(RS_FAST_BATCH_SLEEP_MS);
        }

        const stoppedByUser = !running;
        running = false;
        setRunningUI(false);
        const elapsedMin = Math.round((Date.now() - batchStart) / 60000);
        updateStatus(
            (stoppedByUser ? '中止しました。' : '全件完了！') +
            ` [高速版・同時${concurrency}件] ${completed}/${modelList.length}件処理・ヒット${totalHits}件・${elapsedMin}分`
        );
    }

    repeatSearchFastBtn.addEventListener('click', () => {
        const mode = prompt('リピート検索(高速・実験)\n1 = 全件（リピートリスト＋過去仕入れ実績）\n2 = 指定（search_queueシートに貼ったリストのみ）', '1');
        if (mode === null) return;
        const concInput = prompt(
            'リピート検索(高速・実験)\n同時並列数を指定してください\n' +
            '2 = 安全重視（通常比そこそこ速く、負荷は小さめ）\n' +
            '5 = 速度重視（通常比最大5倍だが未検証・負荷大きめ）',
            '2'
        );
        if (concInput === null) return;
        const concurrency = Math.min(10, Math.max(1, parseInt(concInput.trim(), 10) || RS_FAST_CONCURRENCY));
        const endpoint = mode.trim() === '2' ? '/get-search-queue' : '/get-repeat-search-list';
        updateStatus('型番リスト取得中...');
        GM_xmlhttpRequest({
            method: 'GET',
            url: 'http://localhost:8766' + endpoint,
            timeout: 30000,
            onload: res => {
                try {
                    const data = JSON.parse(res.responseText);
                    const models = data.models || [];
                    if (models.length === 0) {
                        updateStatus(mode.trim() === '2' ? 'search_queueシートが空です' : 'リストが空です');
                        return;
                    }
                    runRepeatSearchFast(models, concurrency);
                } catch (e) {
                    updateStatus('型番リストの取得に失敗しました');
                }
            },
            ontimeout: () => { updateStatus('型番リスト取得タイムアウト'); },
            onerror:   () => { updateStatus('サーバー未起動（0_サーバー起動.batを実行してください）'); },
        });
    });

    // ========== 収集 ==========
    function collectItems() {
        document.querySelectorAll(ITEM_SEL).forEach(el => {
            const id = el.id;
            if (!id || items[id]) return;
            const name  = el.querySelector(NAME_SEL)?.textContent?.trim();
            const price = el.querySelector(PRICE_SEL)?.textContent?.trim().replace(/,/g, '');
            const url   = `https://jp.mercari.com/item/${id}`;
            const image = el.querySelector(IMAGE_SEL)?.src || '';
            if (name && price) items[id] = { name, price, url, image };
        });
    }
    function waitForItems() {
        return new Promise(resolve => {
            const t = setInterval(() => {
                if (document.querySelector(NAME_SEL)) { clearInterval(t); resolve(); }
            }, 300);
            setTimeout(() => { clearInterval(t); resolve(); }, 10000);
        });
    }
    function waitForUrlChange(oldUrl) {
        return new Promise(resolve => {
            const t = setInterval(() => {
                if (location.href !== oldUrl) { clearInterval(t); resolve(); }
            }, 300);
            setTimeout(() => { clearInterval(t); resolve(); }, 10000);
        });
    }
    async function scrollAndCollect() {
        window.scrollTo(0, 0);
        await sleep(400);
        const deadline = Date.now() + MAX_SCROLL;
        while (Date.now() < deadline) {
            if (!running) return;
            collectItems();
            const atBottom = Math.ceil(window.scrollY + window.innerHeight) >= document.body.scrollHeight - 80;
            if (atBottom) { await sleep(800); collectItems(); break; }
            window.scrollBy(0, SCROLL_STEP);
            await sleep(SCROLL_WAIT);
        }
    }

    // ========== 結果表示 ==========
    function showResults(matches) {
        const old = document.getElementById('asin-checker-panel');
        if (old) old.remove();

        if (matches.length === 0) {
            updateStatus('照合完了 — ヒットなし');
            setTimeout(() => { statusEl.style.display = 'none'; }, 5000);
            return;
        }

        const panel = document.createElement('div');
        panel.id = 'asin-checker-panel';
        panel.style.cssText = `
            position:fixed; top:20px; right:20px; z-index:99998;
            background:#fff; border:2px solid #2196F3; border-radius:10px;
            padding:16px; width:420px; max-height:80vh; overflow-y:auto;
            box-shadow:0 4px 20px rgba(0,0,0,0.25); font-size:13px; font-family:sans-serif;
        `;

        const header = document.createElement('div');
        header.style.cssText = 'font-weight:bold; font-size:16px; margin-bottom:12px; color:#2196F3;';
        header.textContent = `★ 仕入れ候補 ${matches.length}件`;
        panel.appendChild(header);

        matches.forEach(m => {
            const row = document.createElement('div');
            row.style.cssText = 'border-top:1px solid #eee; padding:10px 0;';
            row.innerHTML = `
                <div style="font-weight:bold; color:#222; margin-bottom:3px;">${m.model}</div>
                <div style="color:#888; font-size:11px; margin-bottom:4px;">${m.name.slice(0, 65)}</div>
                <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
                    <span style="color:#f44336; font-weight:bold; font-size:15px;">¥${m.mercari_price.toLocaleString()}</span>
                    <span style="color:#999;">→ Amazon ¥${m.amazon_price ? m.amazon_price.toLocaleString() : '?'}</span>
                    <span style="color:#4CAF50; font-weight:bold;">pmax ¥${m.pmax.toLocaleString()}</span>
                </div>
                <div style="color:#2196F3; font-size:12px; margin-top:3px;">
                    差益 ¥${m.diff.toLocaleString()} ／ ASIN: ${m.asin}
                </div>
                <div style="margin-top:4px;">
                    <a href="${m.mercari_url}" target="_blank" style="color:#FF6600; font-size:11px;">メルカリで見る →</a>
                </div>
            `;
            panel.appendChild(row);
        });

        const closeBtn = document.createElement('button');
        closeBtn.textContent = '閉じる';
        closeBtn.style.cssText = `
            margin-top:12px; padding:8px; width:100%;
            background:#f0f0f0; border:none; border-radius:6px; cursor:pointer; font-size:13px;
        `;
        closeBtn.onclick = () => panel.remove();
        panel.appendChild(closeBtn);
        document.body.appendChild(panel);

        updateStatus(`照合完了 — ${matches.length}件ヒット！`);
        setTimeout(() => { statusEl.style.display = 'none'; }, 5000);
    }

    // ========== タイミングログ ==========
    function postTiming(data) {
        return new Promise(resolve => {
            GM_xmlhttpRequest({
                method:   'POST',
                url:      'http://localhost:8766/log-timing',
                headers:  { 'Content-Type': 'application/json' },
                data:     JSON.stringify(data),
                onload:   () => resolve(),
                onerror:  () => resolve(),
                ontimeout: () => resolve(),
            });
        });
    }

    // ========== サーバー送信 ==========
    function sendToServer(itemList, onDone, extra) {
        GM_xmlhttpRequest({
            method:  'POST',
            url:     SERVER_URL,
            headers: { 'Content-Type': 'application/json' },
            data:    JSON.stringify(Object.assign({ items: itemList }, extra || {})),
            timeout: 120000,
            onload: function(res) {
                let result = {};
                try {
                    result = JSON.parse(res.responseText);
                    showResults(result.matches || []);
                } catch(e) {
                    updateStatus('サーバー応答エラー');
                }
                if (onDone) onDone(result);
            },
            ontimeout: function() {
                updateStatus('タイムアウト（60秒）— ヒットはシートに保存済み');
                if (onDone) onDone({});
            },
            onerror: function() {
                updateStatus('サーバー未起動（0_サーバー起動.batを実行してください）');
                // 2026-10-15修正：以前は{}を返してヒット0件の正常完了として扱われていたため、
                // 巡回中にサーバーが落ちると残り全件が「完了」ログのまま無照合で飛ばされて
                // いた。_serverDownを立てて呼び出し元(runBatchFetch)でエラーとして拾わせる。
                if (onDone) onDone({ _serverDown: true });
            },
        });
    }

    function finish(message) {
        const itemList = Object.values(items);
        running = false;
        // バッチモード中は専用処理
        if (localStorage.getItem('batchMode') === 'true' && window.batchFinishOverride) {
            window.batchFinishOverride(message);
            return;
        }
        setRunningUI(false);
        updateStatus(`${message}（${itemList.length}件収集） サーバーに送信中...`);
        sendToServer(itemList);
    }

    // ========== メインループ ==========
    async function run() {
        let pageCount = 0;
        while (running) {
            pageCount++;
            updateStatus(`収集中... ${pageCount}ページ目`);
            await waitForItems();
            await scrollAndCollect();
            if (!running) { finish('中止'); return; }

            const nextBtn = document.querySelector(NEXT_SEL);
            if (!nextBtn) { finish(`${pageCount}ページ完了`); return; }

            updateStatus(`${pageCount}ページ完了（累計 ${Object.keys(items).length}件）→ 次ページ...`);
            const currentUrl = location.href;
            nextBtn.click();
            await waitForUrlChange(currentUrl);
            await sleep(500);
        }
        finish('中止');
    }

    // ========== クローラーリサーチ ==========
    function showGroupPicker(mfrs, categories) {
        categories = categories || [];
        const pickable = [...mfrs, ...categories];
        const groups = [...new Set(pickable.map(m => m.group).filter(g => g))].sort((a, b) => a.localeCompare(b, 'ja', { numeric: true }));
        const groupCounts = {};
        pickable.forEach(m => { if (m.group) groupCounts[m.group] = (groupCounts[m.group] || 0) + 1; });
        const allCount = pickable.filter(m => !m.optIn).length;

        const overlay = document.createElement('div');
        overlay.id = 'group-picker-overlay';
        overlay.style.cssText = `
            position:fixed; inset:0; z-index:100000;
            background:rgba(0,0,0,0.45); display:flex; align-items:center; justify-content:center;
        `;

        const box = document.createElement('div');
        box.style.cssText = `
            background:#fff; border-radius:10px; padding:20px; width:280px; max-height:80vh;
            overflow-y:auto; box-shadow:0 4px 20px rgba(0,0,0,0.3); font-family:sans-serif;
        `;

        const title = document.createElement('div');
        title.textContent = 'クローラーリサーチ - グループを選択';
        title.style.cssText = 'font-weight:bold; font-size:15px; margin-bottom:14px; color:#333;';
        box.appendChild(title);

        const list = document.createElement('div');
        list.style.cssText = 'display:flex; flex-direction:column; gap:8px; margin-bottom:16px;';

        function makeOption(value, label, checked) {
            const wrap = document.createElement('label');
            wrap.style.cssText = 'display:flex; align-items:center; gap:8px; font-size:14px; color:#333; cursor:pointer;';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.className = 'group-picker-check';
            checkbox.value = value;
            checkbox.checked = !!checked;
            wrap.appendChild(checkbox);
            const span = document.createElement('span');
            span.textContent = label;
            wrap.appendChild(span);
            return wrap;
        }

        // 2026-10-15修正：画面の「ALL」は「カテゴリ〜」群（構造2）を除外する仕様だった。
        // optIn自体を廃止したため、ALLに構造2も含まれるようになった（表示もそれに合わせる）。
        // ※一気通貫バッチはグループ名列挙で起動しているため、構造2はこれ以前から毎晩回っていた。
        const allCheckEl = makeOption('ALL', `ALL（${allCount}件・新カテゴリ群も含む）`, true);
        list.appendChild(allCheckEl);
        const groupEls = groups.map(g => {
            const el = makeOption(g, `${g}（${groupCounts[g]}件）`, false);
            list.appendChild(el);
            return el;
        });
        box.appendChild(list);

        const unopenedWrap = document.createElement('label');
        unopenedWrap.style.cssText = 'display:flex; align-items:center; gap:8px; font-size:13px; color:#555; cursor:pointer; margin-bottom:14px; padding-top:8px; border-top:1px solid #eee;';
        const unopenedCheckbox = document.createElement('input');
        unopenedCheckbox.type = 'checkbox';
        unopenedCheckbox.id = 'unopened-only-check';
        unopenedWrap.appendChild(unopenedCheckbox);
        const unopenedSpan = document.createElement('span');
        unopenedSpan.textContent = '「未開封」のみで絞り込む（本文一致も拾う）';
        unopenedWrap.appendChild(unopenedSpan);
        box.appendChild(unopenedWrap);

        // ALLを選んだら個別グループは自動解除、個別グループを選んだらALLは自動解除
        const allCheckbox = allCheckEl.querySelector('input');
        const groupCheckboxes = groupEls.map(el => el.querySelector('input'));
        allCheckbox.addEventListener('change', () => {
            if (allCheckbox.checked) groupCheckboxes.forEach(c => { c.checked = false; });
        });
        groupCheckboxes.forEach(c => {
            c.addEventListener('change', () => {
                if (c.checked) allCheckbox.checked = false;
            });
        });

        const btnRow = document.createElement('div');
        btnRow.style.cssText = 'display:flex; gap:8px;';

        const okBtn = document.createElement('button');
        okBtn.textContent = '開始';
        okBtn.style.cssText = `
            flex:1; padding:10px; background:#9C27B0; color:#fff; border:none;
            border-radius:6px; font-size:14px; cursor:pointer;
        `;
        const cancelBtn = document.createElement('button');
        cancelBtn.textContent = 'キャンセル';
        cancelBtn.style.cssText = `
            flex:1; padding:10px; background:#f0f0f0; color:#333; border:none;
            border-radius:6px; font-size:14px; cursor:pointer;
        `;
        btnRow.appendChild(okBtn);
        btnRow.appendChild(cancelBtn);
        box.appendChild(btnRow);

        overlay.appendChild(box);
        document.body.appendChild(overlay);

        cancelBtn.onclick = () => overlay.remove();
        okBtn.onclick = () => {
            const checked = Array.from(list.querySelectorAll('.group-picker-check:checked')).map(c => c.value);
            const selected = checked.length > 0 ? checked : ['ALL'];
            const unopenedOnly = unopenedCheckbox.checked;
            overlay.remove();
            runBatchFetch([...mfrs, ...categories], selected, unopenedOnly);
        };
    }

    function runBatchWithGroups(mfrs, selected) {
        const targets = selected.map(s => s.toUpperCase());
        const allMfrs = [...mfrs, ...STATIC_CATEGORIES];
        const filtered = targets.includes('ALL') ? allMfrs : allMfrs.filter(m => targets.includes((m.group || '').toUpperCase()));
        const label = targets.includes('ALL') ? 'ALL' : selected.join(',');

        if (filtered.length === 0) {
            updateStatus(`グループ「${label}」は見つかりません`);
            return;
        }

        localStorage.setItem('batchMode',  'true');
        localStorage.setItem('batchList',  JSON.stringify(filtered.map(m => ({name: m.name, url: m.url}))));
        localStorage.setItem('batchIndex', '0');
        updateStatus(`クローラーリサーチ開始 ${filtered.length}件（グループ:${label}）`);
        setTimeout(goNextBatch, 1000);
    }

    async function startBatch() {
        updateStatus('メーカーリストを取得中...');
        try {
            const { mfrs, categories } = await getManufacturersDynamic(
                (attempt, max, e) => updateStatus(`メーカーリスト取得失敗（${e.message}）→ 再試行中 ${attempt}/${max}`)
            );
            showGroupPicker(mfrs, categories);
        } catch (e) {
            updateStatus(`メーカーリスト取得失敗 → 中断（${e.message}）。サーバー(8766)が起動しているか確認してください`);
        }
    }

    function goNextBatch() {
        const list  = JSON.parse(localStorage.getItem('batchList') || '[]');
        const index = parseInt(localStorage.getItem('batchIndex') || '0');
        if (index >= list.length) {
            localStorage.removeItem('batchMode');
            localStorage.removeItem('batchList');
            localStorage.removeItem('batchIndex');
            updateStatus(`クローラーリサーチ完了！ 全${list.length}件`);
            setRunningUI(false);
            if (localStorage.getItem('autoResearch') === 'true') {
                localStorage.removeItem('autoResearch');
                setTimeout(() => window.close(), 5000);
            }
            return;
        }
        const item = list[index];
        const name = item.name || item;
        const url  = item.url  || `https://jp.mercari.com/search?keyword=${encodeURIComponent(name)}&${BATCH_CONDITIONS}`;
        updateStatus(`[${index+1}/${list.length}] ${name} へ移動中...`);
        location.href = url;
    }

    // バッチモード中のページロード時に自動リサーチ開始
    if (localStorage.getItem('batchMode') === 'true') {
        window.addEventListener('load', () => {
            setTimeout(() => {
                const list  = JSON.parse(localStorage.getItem('batchList') || '[]');
                const index = parseInt(localStorage.getItem('batchIndex') || '0');
                const mfr   = list[index] || '';
                updateStatus(`[${index+1}/${list.length}] ${mfr} リサーチ中...`);
                running = true;
                items   = {};
                setRunningUI(true);
                run();
                // run()完了後に次へ（finishをオーバーライド）
                const origFinish = finish;
                window.batchFinishOverride = function(msg) {
                    running = false;
                    const itemList = Object.values(items);
                    updateStatus(`${msg}（${itemList.length}件）→ サーバーに送信中...`);
                    sendToServer(itemList, () => {
                        localStorage.setItem('batchIndex', String(index + 1));
                        setTimeout(goNextBatch, 500);
                    }, { maker: mfr });
                };
            }, 2000);
        });
    }

    // ========== 自動起動（タスクスケジューラ用） ==========
    // URLに ?auto_research=ALL をつけてChromeを起動するとクローラーリサーチが自動開始する
    if (localStorage.getItem('batchMode') !== 'true') {
        const autoGroup = new URLSearchParams(location.search).get('auto_research');
        if (autoGroup) {
            localStorage.setItem('autoResearch', 'true');
            window.addEventListener('load', () => {
                setTimeout(async () => {
                    const groups = autoGroup.toUpperCase() === 'ALL' ? ['ALL'] : autoGroup.split(',');
                    let mfrs, categories;
                    try {
                        const result = await getManufacturersDynamic(
                            (attempt, max, e) => updateStatus(`メーカーリスト取得失敗（${e.message}）→ 再試行中 ${attempt}/${max}`)
                        );
                        mfrs = result.mfrs; categories = result.categories;
                    } catch (e) {
                        // 2026-10-18：古い固定配列への黙ったフォールバックを廃止したため、
                        // ここで失敗したら古いデータでは実行しない。サーバーログに残し、
                        // 夜間チェーンの残り（PayPay・入念調査）は止めずに進める。
                        updateStatus(`メーカーリスト取得失敗 → 今回の自動リサーチは中断（${e.message}）`);
                        await postTiming({ type: 'mfr_list_failed', error: e.message });
                        chainToPayPayIfAuto();
                        return;
                    }
                    // 2026-10-15追加：直前の試行がテンプレート再取得失敗等で途中終了し、
                    // scheduleAutoRetry()が自動リトライ状態を残して再読み込みしてきた場合、
                    // 既に終わった件数の続きから再開する（最初からやり直すと時間の無駄なため）。
                    const groupLabel = groups.join(',');
                    let resumeFrom = 0;
                    const retryState = JSON.parse(localStorage.getItem(AR_RETRY_KEY) || 'null');
                    if (retryState && retryState.group === groupLabel) {
                        resumeFrom = retryState.resumeFrom;
                    }
                    runBatchFetch([...mfrs, ...categories], groups, false, resumeFrom);
                }, 3000);
            });
        }
    }

    // ========== リピート検索の自動起動（2026-11-08追加） ==========
    // ?auto_repeat_search=ALL をつけてこのURLを開くと、ボタン操作・prompt()なしで
    // 全件モードのリピート検索が自動開始する（夜間にメルカリ・ヤフー・ラクマの
    // リピート検索を同時に仕掛けて放置する運用のため）。速度未検証の高速版ではなく
    // 安定版（runRepeatSearch）を使う。
    if (localStorage.getItem('batchMode') !== 'true') {
        const autoRepeatFlag = new URLSearchParams(location.search).get('auto_repeat_search');
        if (autoRepeatFlag) {
            window.addEventListener('load', () => {
                setTimeout(() => {
                    updateStatus('自動起動: リピート検索リスト取得中...');
                    GM_xmlhttpRequest({
                        method: 'GET',
                        url: 'http://localhost:8766/get-repeat-search-list',
                        timeout: 30000,
                        onload: res => {
                            try {
                                const models = JSON.parse(res.responseText).models || [];
                                if (models.length === 0) { updateStatus('リピート検索リストが空です'); return; }
                                runRepeatSearch(models);
                            } catch (e) {
                                updateStatus('型番リストの取得に失敗しました');
                            }
                        },
                        ontimeout: () => { updateStatus('型番リスト取得タイムアウト'); },
                        onerror:   () => { updateStatus('サーバー未起動（0_サーバー起動.batを実行してください）'); },
                    });
                }, 3000);
            });
        }
    }

    // ========== 即時チェック（芋づるで新規登録された型番をその場で確認・2026-10-16追加） ==========
    // 以前は芋づる（Amazon Seller ASIN Scraper）がASINをlist.jsonに登録するだけで終わり、
    // 「今メルカリに出ているか」は次のAR/RT巡回を待つまで分からなかった。
    // amazon_seller_scraper.user.jsがバックグラウンドタブを自動で開き、
    // ?instant_check_queue=型番1,型番2,... （カンマ区切り）で受けて、1タブ内で
    // 順番に全部チェックする（クリック不要の全自動・2026-10-16さらに追加）。
    // 単発の?instant_check=1&keyword=型番（結果一覧の個別リンク用）にも対応。
    if (localStorage.getItem('batchMode') !== 'true') {
        const _qs = new URLSearchParams(location.search);
        const _queueParam = _qs.get('instant_check_queue');
        const _singleKeyword = _qs.get('instant_check') === '1' ? _qs.get('keyword') : null;
        const _instantModels = _queueParam ? _queueParam.split(',').filter(Boolean)
                              : (_singleKeyword ? [_singleKeyword] : []);

        if (_instantModels.length > 0) {
            window.addEventListener('load', () => {
                setTimeout(async () => {
                    const banner = document.createElement('div');
                    banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:14px;text-align:center;font-size:15px;font-weight:700;color:#fff;background:#555;white-space:pre-wrap;max-height:50vh;overflow-y:auto;';
                    banner.textContent = `即時チェック開始：${_instantModels.length}件`;
                    document.body.appendChild(banner);

                    if (!_getSharedTpl()) {
                        banner.textContent = `テンプレート取得中...`;
                        GM_openInTab(SEED_SEARCH_URL, { active: false });
                        if (!(await waitForTemplate(20000))) {
                            banner.style.background = '#c62828';
                            banner.textContent = `テンプレート取得失敗。リアルタイムリサーチ等を一度起動してから再試行してください`;
                            return;
                        }
                    }

                    const lines = [];
                    let hitTotal = 0;
                    // 2026-10-16修正：実機で7件中7件が「HTTP 401」で失敗する事故が発生。
                    // runBatchFetch()にある「テンプレート失効検知→削除→再取得→リトライ」が
                    // ここには無く、一度テンプレートが古くなると以降全件が失敗し続けていた。
                    // 同じ回復ロジックをここにも追加する（1キーワードにつき最大2回まで試行）。
                    for (let i = 0; i < _instantModels.length; i++) {
                        const keyword = _instantModels[i];
                        banner.style.background = '#555';
                        banner.textContent = `即時チェック中 [${i + 1}/${_instantModels.length}]：${keyword}\n` + lines.join('\n');
                        const searchUrl = 'https://jp.mercari.com/search?keyword=' + encodeURIComponent(keyword) +
                            '&status=on_sale&item_condition_id=1&shipping_payer_id=2&sort=created_time&order=desc';

                        let lastError = null;
                        let succeeded = false;
                        for (let attempt = 0; attempt < 2 && !succeeded; attempt++) {
                            try {
                                const items = await fetchCheckerItems(searchUrl, { name: keyword, idx: i + 1, total: _instantModels.length, group: 'instant' });
                                const itemList = Object.values(items);
                                if (itemList.length === 0) {
                                    lines.push(`－「${keyword}」：出品なし`);
                                } else {
                                    const result = await new Promise(resolve => sendToServer(itemList, resolve, { maker: keyword, unopened: false }));
                                    const hits = (result && result.matches) || [];
                                    if (hits.length > 0) {
                                        hitTotal += hits.length;
                                        lines.push(`🎯「${keyword}」：${itemList.length}件中${hits.length}件ヒット！`);
                                    } else {
                                        lines.push(`－「${keyword}」：${itemList.length}件出品中だが条件未達`);
                                    }
                                }
                                succeeded = true;
                            } catch (e) {
                                lastError = e;
                                if (attempt === 0 && (/HTTP 4/.test(e.message) || e.message === 'NO_TEMPLATE')) {
                                    banner.textContent = `[${i + 1}/${_instantModels.length}] ${keyword}：テンプレート失効 → 再取得中...`;
                                    _uw.localStorage.removeItem(_SHARED_TPL_KEY);
                                    GM_openInTab(SEED_SEARCH_URL, { active: false });
                                    if (await waitForTemplate(20000)) {
                                        continue; // テンプレート再取得に成功 → このキーワードをもう1回試す
                                    }
                                }
                                break; // 再取得対象外のエラー、または再取得も失敗 → このキーワードは諦める
                            }
                        }
                        if (!succeeded) {
                            lines.push(`⚠「${keyword}」：チェック失敗（${lastError ? lastError.message : '不明なエラー'}）`);
                        }
                        await sleep(800);
                    }
                    banner.style.background = hitTotal > 0 ? '#2e7d32' : '#757575';
                    banner.textContent = `即時チェック完了：${_instantModels.length}件中ヒット${hitTotal}件` +
                        (hitTotal > 0 ? '（Amacariで確認してください）' : '') + '\n' + lines.join('\n');
                }, 1500);
            });
        }
    }

    startBtn.addEventListener('click', () => { running = true; items = {}; setRunningUI(true); run(); });
    batchBtn.addEventListener('click', startBatch);
    deepScanBtn.addEventListener('click', startDeepScan);
    deepScanMultiBtn.addEventListener('click', startDeepScanMulti);
    stopBtn.addEventListener('click',  () => {
        running = false;
        localStorage.removeItem('batchMode');
        localStorage.removeItem('batchList');
        localStorage.removeItem('batchIndex');
    });

})();

