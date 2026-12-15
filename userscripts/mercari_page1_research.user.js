// ==UserScript==
// @name         メルカリ リアルタイムリサーチ
// @namespace    http://tampermonkey.net/
// @version      3.39
// @description  リアルタイムリサーチ：メーカー101社内蔵・fetch+XHRインターセプト・オークション観測ログ追加・manufacturersシートとの差分9件（新規メーカー4件＋新設カテゴリ5件）を追加・新規開拓5社（ムサシ・ボンマック・ピクセラ・レコルト・CFD販売）を追加・他スクリプトと共有の左下ボタンスタックに統合しUIの乱立を解消・2026-09-07：STATIC_MAKERS(手動追記が必要なため実測でmanufacturersシート286件に対し159件まで乖離)を、サーバーの/get-manufacturersからの動的取得に変更（サーバー未起動時は従来の内蔵リストにフォールバック）・2026-09-13：ページ読み込みのたびに無条件でメーカーリストを先読みしていたのをやめ、実際にRTを開始する時だけ取得するよう変更（発掘リサーチ等の高速なページ遷移中に無関係な接続エラーが大量発生していた問題への対応）・2026-10-02：①1メーカーあたり最大3ページまで遡って取得するよう変更（ページ1のみでは自動リサーチが拾う売れ残り2ページ目以降をRTが構造的に取りこぼしていたため）②maker名をサーバーに送っていなかったため、実験緩和ルール対象のエレコム・サンワサプライ・アイ・オー・データがRTだけ常に厳しい通常ルールで判定されていたバグを修正③動的取得成功時にSTATIC_MAKERS同梱のカテゴリ横断検索（約50件）が丸ごと脱落していた問題を修正し、動的取得の成否に関わらず常時合流するよう分離・2026-10-20：buildBodyFromUrl()がbrandId/categoryIdしか巡回先URLから反映しておらず、item_condition_id（新品指定）・status・価格帯・keyword等は最初にテンプレートを取得した時の値のまま全メーカー・全カテゴリで使われ続けていたバグを修正（実機で設定上のコンディションが新品以外の商品が多数ヒットに含まれる実害を確認）・2026-11-13：8サイクルに1回、全メーカーを売り切れ(status=sold_out)で取得し/collect-itemsへ送る型番収集サイクルを追加（RTは常時回っていて忘れられないため、別途起動が必要だったクローラーコレクトを相乗りさせる狙い。頻度はCOLLECT_EVERY_N_CYCLESで調整可能）・2026-11-20：対象を「メーカー巡回（従来のRT）」と「リアルタイムリピート（RR：仕入れ実績のある型番だけを型番キーワードで検索）」から切り替えられるようにした（実験）・2026-11-26：v3.35 混合モード（RR3周→RT1周）を追加。v3.36 「個人出品のみ」がAPIに渡っておらずRRにメルカリShopsが混ざっていたバグを修正（IDがm＋数字以外を除外）・2026-12-06：v3.37 型番収集（売り切れ）サイクルを停止（COLLECT_ENABLED=false）。新型番から仕入れ0のため、その時間をRTに回す・2026-12-06：v3.38 RRの周ごとに、仕入れ実績の多いRTの巡回先（上位最大25か所・rr_list.jsonのhot_makers）を1ページずつ相乗りで見る・2026-12-15：v3.39 同じ検索（カテゴリ・ブランド・キーワードが同じ）を1周に何度も見ていたのを1回に。シートから巡回先が取れない時は内蔵の古いリストではなく前回取れたリストを使う（シートで止めた巡回先が回り続けていたため）
// @match        https://jp.mercari.com/*
// @grant        none
// @run-at       document-start
// @updateURL    https://raw.githubusercontent.com/tomo3104/amacari-app/main/userscripts/mercari_page1_research.user.js
// @downloadURL  https://raw.githubusercontent.com/tomo3104/amacari-app/main/userscripts/mercari_page1_research.user.js
// ==/UserScript==

(function () {
    'use strict';

    const SERVER      = 'http://localhost:8766/check-mercari';
    const COLLECT_SERVER = 'http://localhost:8766/collect-items';
    const WAIT_MS     = 60000;  // サイクル間の待機
    const FETCH_DELAY = 3000;   // カテゴリ間のfetch間隔
    // 2026-11-13追加：RTは常時回っていて忘れられることがないため、クローラーコレクト
    // （型番収集・売り切れ商品対象）をこのサイクルに相乗りさせる。Nサイクルに1回だけ、
    // 全メーカーのURLのstatusをon_sale→sold_outに差し替えて取得し、/check-mercari
    // （販売中×list.json照合）の代わりに/collect-items（新規型番の発見・mercariシート
    // 蓄積）へ送る。まずは8サイクルに1回から試して、様子を見て頻度を調整する。
    const P1_CYCLE_COUNT      = 'p1r_cycle_count';
    const COLLECT_EVERY_N_CYCLES = 8;
    // 2026-12-06：型番収集サイクルを止める（ユーザー合意）。11/17以降に増えた新しいASIN約2.9万件から仕入れ0件、
    // 型番はもう十分（見た出品の14%が一致・ヒットを絞るのは値段）。その時間（1日約1時間）をRT（新着の照合）に回す。
    // 再開するときは true にする。
    const COLLECT_ENABLED = false;
    // 2026-11-26：型番収集はRTの周だけで数える（混合モードで全体の周回数で数えると、RTの周の半分が収集に化けるため）
    const P1_RT_CYCLE_COUNT   = 'p1r_rt_cycle_count';
    // 2026-11-26追加：混合モード（RRをMIX_RR_PER_RT周 → RTを1周、の繰り返し）。
    // RRで実績型番の新着を早く拾いつつ、RTで新しい型番の仕入れ・型番回収も止めないため（ユーザーと合意）。
    const P1_MIX_COUNT        = 'p1r_mix_count';
    const MIX_RR_PER_RT       = 3;
    // 2026-10-02追加：RTがページ1（新着順）しか見ないため、自動リサーチが拾う
    // 「売れ残り（2ページ目以降）」の95%をRTは構造的に取りこぼしていることが
    // 20日分のログ分析で判明。1メーカーあたり最大3ページまで遡ることで、
    // RTの高頻度（約48回/日）を維持したまま自動リサーチとの守備範囲の重複を
    // 減らす。ページ間はPAGE_FETCH_DELAY（同一メーカー内なので短め）で間引く。
    const MAX_PAGES        = 3;
    const PAGE_FETCH_DELAY = 800;

    const P1_MODE      = 'p1r_mode';
    const P1_CURSOR    = 'p1r_cursor';
    const P1_FOUND     = 'p1r_found';
    const P1_LOG       = 'p1r_log';
    const P1_HEARTBEAT = 'p1r_hb';
    const P1_PHASE     = 'p1r_phase';    // 'capture' | 'loop'
    const P1_CAPTURES  = 'p1r_captures'; // localStorage に保存するキャプチャデータ
    const WD_TIMEOUT   = 300000;         // ウォッチドッグ5分

    // 2026-11-20追加：リアルタイムリピート（RR・実験）。メーカーの新着巡回の代わりに、
    // 仕入れ実績のある型番（サーバーの/get-rr-list＝build_rr_list.pyが生成）を型番
    // キーワードで検索する。1周＝tier1（上位200件）全部＋tier2から順番にRR_TIER2_SLICE件。
    // 型番検索は新着順の1ページ目だけで十分なためRR_MAX_PAGES=1。
    // 送信時の名前は「[R] [RR] 」始まり（[R]を含むのでAmacariではRTタブに出る）。
    const P1_TARGET      = 'p1r_target';     // 'maker'（既定・従来のRT） | 'repeat'（RR）
    const P1_RR_OFFSET   = 'p1r_rr_offset';  // tier2の次の開始位置
    const RR_TIER2_SLICE = 200;
    const RR_MAX_PAGES   = 1;
    const RR_LIST_URL    = 'http://localhost:8766/get-rr-list';
    let _rrAll = null;          // /get-rr-listの結果（tier付き）
    let _activeTarget = null;   // 現在_searchUrlsを組んだ対象（途中切り替えの検知用）
    // 2026-12-06追加（v3.38）：RTの当たりの8割は上位20か所の巡回先に集まっているが、混合モードでは
    // RTが4周に1回（約2時間45分おき）しか来ない。RRの周ごとに、その上位の巡回先も1ページ（新着）だけ見る。
    // 対象は rr_list.json の hot_makers（build_rr_list.py が hits・purchased の収集元から毎晩集計）のうち、
    // RTの巡回先名と一致したもの。送信はRT扱い（[R]・source=realtime）。0 にすると止まる。
    const RR_HOT_MAKERS_MAX = 25;
    let _rrHotMakers = [];      // /get-rr-list の hot_makers（名前と当たり数）
    let _rrHotEntries = [];     // RRの周に足す巡回先 {name, url, kind:'maker'}


    const STATIC_MAKERS = [
        { name: 'エレコム', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3908' },
        { name: 'アイ・オー・データ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=12598' },
        { name: 'サンワサプライ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=4132' },
        { name: 'ホリ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=47396' },
        { name: 'アイリスオーヤマ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2555' },
        { name: 'カシオ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&category_id=113%2C3888%2C4136&brand_id=2905&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088' },
        { name: 'データシステム', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=37498' },
        { name: '東芝', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3289' },
        { name: 'サンエイ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16172' },
        { name: 'ソニー', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3285' },
        { name: 'パナソニック', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3291' },
        { name: 'シャープ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&category_id=1027%2C10712%2C1106%2C113%2C1156%2C1206%2C1262%2C1318%2C1328%2C1844%2C2634%2C3%2C3088%2C3134%2C3675%2C3694%2C3875%2C3888%2C4%2C4136%2C5%2C5597%2C6%2C6386%2C69%2C8%2C839%2C840%2C841%2C9%2C968%2C9879&brand_id=3282&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088' },
        { name: 'INAX', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16537' },
        { name: '藤井電工', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=44586' },
        { name: 'LIXIL', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=17518' },
        { name: 'KVK', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16671' },
        { name: 'maxell', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=13268' },
        { name: '日本アンテナ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=39915' },
        { name: 'Yupiteru', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=4191' },
        { name: 'buffalo', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16814' },
        { name: '象印', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3284' },
        { name: 'MASPRO', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=48137' },
        { name: 'PHILIPS', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3295' },
        { name: 'GENTOS', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3386' },
        { name: 'tanita', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2718' },
        { name: 'TWINBIRD', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2726' },
        { name: 'ティファール', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&category_id=3888%2C4136%2C7&brand_id=2732&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088' },
        { name: '三和電子', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=31232' },
        { name: 'KOIZUMI', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=9091' },
        { name: 'omron', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=8945' },
        { name: '日立', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3292' },
        { name: 'オーム電機', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=25283' },
        { name: '朝日電器', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=18988' },
        { name: 'TOTO', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=7143' },
        { name: 'DXアンテナ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=37015' },
        { name: 'LOGITEC', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=54092' },
        { name: 'TESCOM', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=10520' },
        { name: 'KING JIM', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16628' },
        { name: 'audio technica', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3274' },
        { name: 'YAMAHA', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3565' },
        { name: '岩谷産業', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2578' },
        { name: 'Karcher', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3279' },
        { name: 'エムケー精工', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=24400' },
        { name: '三菱電機', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%83%91%E3%83%B3%20%E3%81%B5%E3%81%9F%20%E3%83%86%E3%83%BC%E3%83%97%20%E3%83%95%E3%82%A1%E3%82%A4%E3%83%AB%20%E3%83%95%E3%83%A9%E3%82%A4%E3%83%91%E3%83%B3%20%E3%83%86%E3%83%97%E3%83%A9%E3%83%86%E3%83%BC%E3%83%97&brand_id=3302&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088' },
        { name: 'Rinnai', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%83%91%E3%83%B3%20%E3%81%B5%E3%81%9F%20%E3%83%86%E3%83%BC%E3%83%97%20%E3%83%95%E3%82%A1%E3%82%A4%E3%83%AB%20%E3%83%95%E3%83%A9%E3%82%A4%E3%83%91%E3%83%B3%20%E3%83%86%E3%83%97%E3%83%A9%E3%83%86%E3%83%BC%E3%83%97&brand_id=17134&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088' },
        { name: 'Verbatim', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%83%91%E3%83%B3%20%E3%81%B5%E3%81%9F%20%E3%83%86%E3%83%BC%E3%83%97%20%E3%83%95%E3%82%A1%E3%82%A4%E3%83%AB%20%E3%83%95%E3%83%A9%E3%82%A4%E3%83%91%E3%83%B3%20%E3%83%86%E3%83%97%E3%83%A9%E3%83%86%E3%83%BC%E3%83%97&brand_id=17443&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088' },
        { name: '山善', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%82%A4%E3%83%B3%E3%82%AF%20%E6%99%82%E8%A8%88&category_id=100%2C10712%2C1106%2C1156%2C1262%2C3675%2C3694%2C3710%2C3716%2C3728%2C3733%2C3756%2C3770%2C3779%2C3811%2C3820%2C3829%2C3830%2C3831%2C3832%2C3875%2C4124%2C4136%2C5457%2C839%2C840%2C968%2C98%2C99&brand_id=17484&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088' },
        { name: 'エプソン', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%82%A4%E3%83%B3%E3%82%AF%20%E6%99%82%E8%A8%88&category_id=100%2C10712%2C1106%2C1156%2C1262%2C3675%2C3694%2C3710%2C3716%2C3728%2C3733%2C3756%2C3770%2C3779%2C3811%2C3820%2C3829%2C3830%2C3831%2C3832%2C3875%2C4124%2C4136%2C5457%2C839%2C840%2C968%2C98%2C99&brand_id=10495&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088' },
        { name: 'キヤノン', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%20%E7%A0%B4%E3%82%8C%20%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8%20%E3%82%B1%E3%83%BC%E3%82%B9%20%E9%9B%BB%E6%B1%A0%20%E3%82%A4%E3%83%B3%E3%82%AF%20%E6%99%82%E8%A8%88&category_id=100%2C10712%2C1106%2C1156%2C1262%2C3675%2C3694%2C3710%2C3716%2C3728%2C3733%2C3756%2C3770%2C3779%2C3811%2C3820%2C3829%2C3830%2C3831%2C3832%2C3875%2C4124%2C4136%2C5457%2C839%2C840%2C968%2C98%2C99&brand_id=3277&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&d664efe3-ae5a-4824-b729-e789bf93aba9=B38F1DC9286E0B80812D9B19DB14298C1FF1116CA8332D9EE9061026635C9088' },
        { name: 'NORITZ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=7140' },
        { name: 'crucial', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=28504' },
        { name: 'JVC', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=31712' },
        { name: 'Vitantonio', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2777' },
        { name: 'HATAYA', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=41478' },
        { name: 'PIAA', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=42426' },
        { name: 'Kalita', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2629' },
        { name: 'CAR MATE', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=25978' },
        { name: 'IPF', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=18328' },
        { name: 'Pioneer', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=4129' },
        { name: 'Microsoft', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3300' },
        { name: 'NEC', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3255' },
        { name: 'OLYMPUS', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3276' },
        { name: 'ハクバ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=7205' },
        { name: 'エーモン', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=23430' },
        { name: 'アオシマ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=18569' },
        { name: 'ボッシュ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=1131' },
        { name: 'ドリテック', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2740' },
        { name: 'ダイニチ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2711' },
        { name: 'エアテックス', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=23040' },
        { name: 'カクダイ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16595' },
        { name: 'ムラテックKDS', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=49681' },
        { name: 'マックス', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16801' },
        { name: 'アネスト岩田', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=19602' },
        { name: 'スズキット', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=33850' },
        { name: 'タスカム', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=15553' },
        { name: 'ケンコートキナー', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=4196' },
        { name: 'ナカバヤシ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16921' },
        { name: 'タイガー魔法瓶', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=35676' },
        { name: '白光', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=41538' },
        { name: 'タカギ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=35895' },
        { name: 'メリタ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=17139' },
        { name: 'タジマ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=36031' },
        { name: 'ZOOM', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2144' },
        { name: 'キャットアイ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3347' },
        { name: 'ブラザー', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=15339' },
        { name: 'キャプテンスタッグ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2636' },
        { name: 'パイロット', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=10505' },
        { name: '高儀', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=35896' },
        { name: 'コクヨ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16649' },
        { name: '貝印', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2620' },
        { name: 'サーモス', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2669' },
        { name: 'ドウシシャ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=2737' },
        { name: 'ライソン', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16725' },
        { name: 'シマノ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=3391' },
        { name: 'マキタ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=9916' },
        { name: 'タミヤ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=36300' },
        { name: 'ライト・照明', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=65' },
        { name: 'テレビ・映像機器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=98' },
        { name: 'オーディオ機器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=99' },
        { name: '生活家電', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=101' },
        { name: 'ノートPC', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=840' },
        { name: 'PC周辺機器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=841' },
        { name: 'テレビ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=848' },
        { name: '旅行用品', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=935' },
        { name: 'カーナビ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1113' },
        { name: 'カーオーディオ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1114' },
        { name: 'ETC車載器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1117' },
        { name: 'PCパーツ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1156' },
        { name: 'アウトドア', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1164' },
        { name: 'ラウンド用品・アクセサリー', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1190' },
        { name: '美容家電', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1237' },
        { name: '冷暖房・空調', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1243' },
        { name: 'ディスプレイ・モニター', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1262' },
        { name: 'アウトドア・釣り・旅行用品', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=2634' },
        { name: '旅行用家電', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3117' },
        { name: 'キーボード', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3710' },
        { name: 'マウス・トラックボール', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3716' },
        { name: 'PC用ゲームコントローラー・コンバーター', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3728' },
        { name: 'プリンター・複合機本体', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3733' },
        { name: '外付けハードディスク・ドライブ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3756' },
        { name: 'ルーター・ネットワーク機器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3770' },
        { name: 'PCケーブル・コネクタ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3779' },
        { name: 'スキャナー', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3811' },
        { name: '分配器・切替器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3820' },
        { name: 'Webカメラ の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3829' },
        { name: 'PCスピーカー の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3831' },
        { name: 'PC周辺機器 その他 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3832' },
        { name: 'メモリーカード', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3875' },
        { name: '望遠鏡・光学機器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=4124' },
        { name: '生活家電・空調', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=4136' },
        { name: '電池・充電池アクセサリー の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=4290' },
        { name: '電卓 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5457' },
        { name: '防犯・セーフティ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5497' },
        { name: '電動工具・エア工具', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5598' },
        { name: '住宅設備 屋外照明 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5865' },
        { name: '住宅設備 キッチン の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5873' },
        { name: '住宅設備 空調設備 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5874' },
        { name: '住宅設備 水回り・配管 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5875' },
        { name: '住宅設備 トイレ の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5877' },
        { name: '計測・検査', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5907' },
        { name: '電設資材 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5961' },
        { name: 'ゴルフ GPSナビ の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=8096' },
        { name: 'ゴルフ用距離計 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=8097' },
        // 2026-08-28追加：manufacturersシートにあるがこのスクリプトの内蔵リストに
        // 反映されていなかった9件（新規メーカー4件＋新設カテゴリ5件）。このRTスクリプトは
        // 他ルートと違いmanufacturersシートを動的に読まず内蔵リストを使うため、
        // シート側に追加しても自動では反映されない（手動で都度追記が必要）。
        { name: 'カロッツェリア', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=57325' },
        { name: 'BRUNO', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=10011' },
        { name: 'アイホン', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=18382' },
        { name: '外付けHDD・ドライブ', url: 'https://jp.mercari.com/search?item_condition_id=1&shipping_payer_id=2&price_min=1000&price_max=10000&status=on_sale&sort=created_time&order=desc&item_types=mercari&category_id=3756' },
        { name: 'プリンター・複合機', url: 'https://jp.mercari.com/search?item_condition_id=1&shipping_payer_id=2&price_min=1000&price_max=10000&status=on_sale&sort=created_time&order=desc&item_types=mercari&category_id=3733' },
        { name: '家電カテゴリ', url: 'https://jp.mercari.com/search?category_id=1244%2C1245%2C1246%2C1248%2C1250%2C1251%2C1252%2C1253%2C4142%2C4143%2C4150%2C4158%2C4184%2C4188%2C4193%2C4198%2C4231%2C4232%2C4246%2C4290%2C4293%2C865%2C866%2C867%2C869%2C870%2C871%2C873%2C874%2C875%2C878&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari' },
        { name: 'カメラカテゴリ', url: 'https://jp.mercari.com/search?category_id=1255%2C4021%2C4074%2C4081%2C4096%2C4121%2C4122%2C4124%2C843%2C845%2C846%2C847%2C98%2C99&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari' },
        { name: 'スマホカテゴリ', url: 'https://jp.mercari.com/search?category_id=10792%2C10793%2C1106%2C1156%2C1209%2C1262%2C1689%2C3660%2C3662%2C3663%2C3666%2C3673%2C3674%2C3690%2C3691%2C3692%2C3693%2C3703%2C3705%2C3707%2C3709%2C3710%2C3716%2C3728%2C3733%2C3756%2C3770%2C3779%2C3811%2C3820%2C3829%2C3830%2C3831%2C3832%2C3834%2C3839%2C3844%2C3848%2C3875%2C983%2C984%2C986&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari' },
        // 2026-08-28追加：新規開拓メーカー3社（ムサシ/RITEXセンサーライト・ボンマック・ピクセラ）。
        // パイオニアは検討したが既存の'Pioneer'（brand_id=4129）と同一ブランドのため見送り。
        { name: 'ムサシ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=16900' },
        { name: 'ボンマック', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=47613' },
        { name: 'ピクセラ', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=42904' },
        // 2026-08-28追加：新規開拓メーカー2社（レコルト・CFD販売）。
        // ブルーノは既存の'BRUNO'（brand_id=10011）と同一ブランドのため見送り。
        // AVIOTはAmazon側で全サンプルAPPROVAL_REQUIRED（出品許可制）のため見送り。
        { name: 'レコルト', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=53520' },
        { name: 'CFD販売', url: 'https://jp.mercari.com/search?exclude_keyword=%E9%96%8B%E5%B0%81%E6%B8%88%E3%81%BF%E3%80%80%E7%A0%B4%E3%82%8C%E3%80%80%E3%83%80%E3%83%A1%E3%83%BC%E3%82%B8&price_min=1000&price_max=20000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari&brand_id=31328' }
    ];

    // 2026-10-02追加：/get-manufacturers が成功するとloadMakers()がSTATIC_MAKERS全体を
    // 動的リストで「丸ごと置き換え」ていたため、STATIC_MAKERSに同梱されていた
    // カテゴリ横断検索（ライト・照明〜スマホカテゴリ等、約50件・ブランド不問で
    // ¥1,000〜¥20,000を拾う網）が、動的取得が安定して成功するようになって以降
    // RTから完全に失われていた（手動実行のクローラーリサーチ側には同等のCAT/CAT2が
    // 残っており、RTだけがこの網を欠いた状態で動き続けていた）。動的取得の成否に
    // 関わらず常に合流させる別枠として独立させる。
    const STATIC_CATEGORIES = [
        { name: 'ライト・照明', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=65' },
        { name: 'テレビ・映像機器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=98' },
        { name: 'オーディオ機器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=99' },
        { name: '生活家電', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=101' },
        { name: 'ノートPC', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=840' },
        { name: 'PC周辺機器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=841' },
        { name: 'テレビ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=848' },
        { name: '旅行用品', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=935' },
        { name: 'カーナビ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1113' },
        { name: 'カーオーディオ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1114' },
        { name: 'ETC車載器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1117' },
        { name: 'PCパーツ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1156' },
        { name: 'アウトドア', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1164' },
        { name: 'ラウンド用品・アクセサリー', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1190' },
        { name: '美容家電', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1237' },
        { name: '冷暖房・空調', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1243' },
        { name: 'ディスプレイ・モニター', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=1262' },
        { name: 'アウトドア・釣り・旅行用品', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=2634' },
        { name: '旅行用家電', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3117' },
        { name: 'キーボード', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3710' },
        { name: 'マウス・トラックボール', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3716' },
        { name: 'PC用ゲームコントローラー・コンバーター', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3728' },
        { name: 'プリンター・複合機本体', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3733' },
        { name: '外付けハードディスク・ドライブ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3756' },
        { name: 'ルーター・ネットワーク機器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3770' },
        { name: 'PCケーブル・コネクタ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3779' },
        { name: 'スキャナー', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3811' },
        { name: '分配器・切替器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3820' },
        { name: 'Webカメラ の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3829' },
        { name: 'PCスピーカー の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3831' },
        { name: 'PC周辺機器 その他 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3832' },
        { name: 'メモリーカード', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=3875' },
        { name: '望遠鏡・光学機器', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=4124' },
        { name: '生活家電・空調', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=4136' },
        { name: '電池・充電池アクセサリー の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=4290' },
        { name: '電卓 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5457' },
        { name: '防犯・セーフティ', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5497' },
        { name: '電動工具・エア工具', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5598' },
        { name: '住宅設備 屋外照明 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5865' },
        { name: '住宅設備 キッチン の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5873' },
        { name: '住宅設備 空調設備 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5874' },
        { name: '住宅設備 水回り・配管 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5875' },
        { name: '住宅設備 トイレ の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5877' },
        { name: '計測・検査', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5907' },
        { name: '電設資材 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=5961' },
        { name: 'ゴルフ GPSナビ の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=8096' },
        { name: 'ゴルフ用距離計 の検索結果', url: 'https://jp.mercari.com/search?status=on_sale&shipping_payer_id=2&item_condition_id=1&price_min=1000&price_max=20000&sort=created_time&order=desc&category_id=8097' },
        { name: '外付けHDD・ドライブ', url: 'https://jp.mercari.com/search?item_condition_id=1&shipping_payer_id=2&price_min=1000&price_max=10000&status=on_sale&sort=created_time&order=desc&item_types=mercari&category_id=3756' },
        { name: 'プリンター・複合機', url: 'https://jp.mercari.com/search?item_condition_id=1&shipping_payer_id=2&price_min=1000&price_max=10000&status=on_sale&sort=created_time&order=desc&item_types=mercari&category_id=3733' },
        { name: '家電カテゴリ', url: 'https://jp.mercari.com/search?category_id=1244%2C1245%2C1246%2C1248%2C1250%2C1251%2C1252%2C1253%2C4142%2C4143%2C4150%2C4158%2C4184%2C4188%2C4193%2C4198%2C4231%2C4232%2C4246%2C4290%2C4293%2C865%2C866%2C867%2C869%2C870%2C871%2C873%2C874%2C875%2C878&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari' },
        { name: 'カメラカテゴリ', url: 'https://jp.mercari.com/search?category_id=1255%2C4021%2C4074%2C4081%2C4096%2C4121%2C4122%2C4124%2C843%2C845%2C846%2C847%2C98%2C99&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari' },
        { name: 'スマホカテゴリ', url: 'https://jp.mercari.com/search?category_id=10792%2C10793%2C1106%2C1156%2C1209%2C1262%2C1689%2C3660%2C3662%2C3663%2C3666%2C3673%2C3674%2C3690%2C3691%2C3692%2C3693%2C3703%2C3705%2C3707%2C3709%2C3710%2C3716%2C3728%2C3733%2C3756%2C3770%2C3779%2C3811%2C3820%2C3829%2C3830%2C3831%2C3832%2C3834%2C3839%2C3844%2C3848%2C3875%2C983%2C984%2C986&price_min=1000&price_max=10000&item_condition_id=1&shipping_payer_id=2&status=on_sale&sort=created_time&order=desc&item_types=mercari' },
    ];

    let _searchUrls = [];  // STATIC_MAKERS から初期化
    let _fetchInternal = false; // 自前のfetchCategory呼び出しを区別するフラグ

    function normalizeRtUrl(url) {
        try {
            const u = new URL(url);
            u.searchParams.set('price_min', '1000');
            u.searchParams.set('price_max', '20000');
            u.searchParams.set('sort', 'created_time');
            u.searchParams.set('order', 'desc');
            if (!u.searchParams.has('item_types')) u.searchParams.set('item_types', 'mercari');
            return u.toString();
        } catch (e) {
            return url;
        }
    }

    // 2026-09-07追加：STATIC_MAKERSは手動で追記しない限りmanufacturersシートへの
    // 新規追加が反映されない構造だった。自動リサーチ側(mercari_asin_checker.user.js)
    // の固定配列と比較した結果、双方ともシート(実測286件)に追いつけておらず(それぞれ
    // 144件・159件どまり)、「どちらかが遅れている」のではなく両方とも同じ構造的な
    // 問題を抱えていたと判明。サーバーの/get-manufacturersからシートを正本として
    // 動的取得し、シートが更新されれば次回実行時から自動的に反映されるようにする。
    // サーバー未起動時は従来の内蔵リストにフォールバックする。
    // このスクリプトは@grant noneのためGM_xmlhttpRequestが使えず、素のfetch()を使う
    // （/get-manufacturersは既にCORSヘッダーを返す実装になっているため呼び出せる）。
    // 2026-12-15 v3.39：シートから取れなかった時に内蔵の古いリスト（STATIC_MAKERS）へ戻ると、
    // シートで止めた巡回先（CAR MATE・シマノ等 D=0）まで毎周回っていた（rt_source_daily で確認）。
    // 取れた時のリストを端末に保存しておき、取れない時はまずそれを使う。待ち時間も8秒→20秒。
    const P1_MAKERS_CACHE = 'p1r_makers_cache';
    let _makersSource = '';
    function fetchDynamicMakers() {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20000);
        return fetch('http://localhost:8766/get-manufacturers', { signal: controller.signal })
            .then(res => res.json())
            .then(data => {
                const list = (data.manufacturers || []).filter(m => m.url);
                if (list.length === 0) throw new Error('empty');
                try { ls.set(P1_MAKERS_CACHE, JSON.stringify(list.map(m => ({ name: m.name, url: m.url })))); } catch (e) {}
                _makersSource = 'server';
                return list;
            })
            .catch(() => {
                try {
                    const cached = JSON.parse(ls.get(P1_MAKERS_CACHE) || 'null');
                    if (cached && cached.length > 0) { _makersSource = 'cache'; return cached; }
                } catch (e) {}
                _makersSource = '';
                return null;
            })
            .finally(() => clearTimeout(timer));
    }

    // 2026-12-15 v3.39：同じ検索を1周に何度も見ていた（manufacturersシートの同名の重複行・
    // 内蔵カテゴリ（STATIC_CATEGORIES）・【構造】行が同じ category_id。47カテゴリ・RT取得時間の約35%）。
    // カテゴリ・ブランド・キーワードが同じ検索は最初の1つだけ残す（シート側の名前が優先）。
    function searchKey(url) {
        try {
            const q = new URL(url).searchParams;
            const k = [q.get('category_id') || '', q.get('brand_id') || '', q.get('keyword') || ''];
            return k.join('') ? k.join('|') : url;
        } catch (e) {
            return url;
        }
    }
    function dedupeTargets(list) {
        const seen = new Set();
        const out = [];
        for (const m of list) {
            const k = searchKey(m.url);
            if (seen.has(k)) continue;
            seen.add(k);
            out.push(m);
        }
        return out;
    }

    async function loadMakers() {
        const dynamic = await fetchDynamicMakers();
        let makerUrls;
        if (dynamic && dynamic.length > 0) {
            makerUrls = dynamic.map(m => ({ name: m.name, url: normalizeRtUrl(m.url) }));
            p1Log(`makers: ${makerUrls.length}件（${_makersSource === 'cache' ? 'サーバーから取れず・前回取得分' : 'サーバーから動的取得'}）`);
        } else {
            makerUrls = STATIC_MAKERS.map(m => ({ name: m.name, url: normalizeRtUrl(m.url) }));
            p1Log(`makers: ${makerUrls.length}件（内蔵リスト・フォールバック）`);
        }
        // STATIC_CATEGORIESは動的取得の成否に関わらず常に合流させる（上のコメント参照）。
        // 同じ検索の重複は dedupeTargets で除く（v3.39）。
        const categoryUrls = STATIC_CATEGORIES.map(m => ({ name: m.name, url: normalizeRtUrl(m.url) }));
        const all = makerUrls.concat(categoryUrls);
        _searchUrls = dedupeTargets(all);
        _activeTarget = 'maker';
        p1Log(`makers合計: ${_searchUrls.length}件（カテゴリ横断${categoryUrls.length}件含む・同じ検索の重複${all.length - _searchUrls.length}件を除外）`);
    }

    // ── リアルタイムリピート（RR）の対象 ───────────────────────────────────
    // 対象：'maker'（RT）／'repeat'（RR）／'mix'（RR×MIX_RR_PER_RT周＋RT×1周）
    function targetMode() {
        const v = ls.get(P1_TARGET);
        return v === 'repeat' || v === 'mix' ? v : 'maker';
    }
    function isRepeatTarget() { return targetMode() === 'repeat'; }
    function isMixTarget() { return targetMode() === 'mix'; }
    // この周をRRで回すか（混合モードは P1_MIX_COUNT で RR,RR,RR,RT … と回す）
    function wantRepeatThisCycle() {
        const m = targetMode();
        if (m === 'repeat') return true;
        if (m === 'maker') return false;
        const n = parseInt(ls.get(P1_MIX_COUNT) || '0', 10);
        return (n % (MIX_RR_PER_RT + 1)) !== MIX_RR_PER_RT;
    }
    function modeLabel() {
        const m = targetMode();
        return m === 'repeat' ? 'リアルタイムリピート' : m === 'mix' ? `混合（RR${MIX_RR_PER_RT}周＋RT1周）` : 'メーカー巡回';
    }
    function modeColor() {
        const m = targetMode();
        return m === 'repeat' ? '#6a1b9a' : m === 'mix' ? '#00695c' : '#0d47a1';
    }

    function buildRrUrl(model) {
        const u = new URL('https://jp.mercari.com/search');
        u.searchParams.set('keyword', model);
        u.searchParams.set('status', 'on_sale');
        u.searchParams.set('sort', 'created_time');
        u.searchParams.set('order', 'desc');
        u.searchParams.set('item_condition_id', '1');
        u.searchParams.set('shipping_payer_id', '2');
        u.searchParams.set('item_types', 'mercari');
        return u.toString();
    }

    async function fetchRrList() {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
            const res = await _origFetch.call(window, RR_LIST_URL, { signal: controller.signal });
            const data = await res.json();
            _rrHotMakers = Array.isArray(data.hot_makers) ? data.hot_makers.filter(m => m && m.name) : [];
            return (data.models || []).filter(m => m && m.model);
        } catch (e) {
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    // 1周分の検索先を組む：tier1全部＋tier2から順番にRR_TIER2_SLICE件（周ごとにずらす）
    function buildRrCycle() {
        const tier1 = _rrAll.filter(m => m.tier === 1);
        const tier2 = _rrAll.filter(m => m.tier !== 1);
        let slice = [];
        if (tier2.length > 0) {
            let offset = parseInt(ls.get(P1_RR_OFFSET) || '0', 10);
            if (!(offset >= 0 && offset < tier2.length)) offset = 0;
            for (let k = 0; k < Math.min(RR_TIER2_SLICE, tier2.length); k++) {
                slice.push(tier2[(offset + k) % tier2.length]);
            }
            ls.set(P1_RR_OFFSET, String((offset + RR_TIER2_SLICE) % tier2.length));
        }
        return _rrHotEntries.concat(tier1.concat(slice).map(m => ({ name: m.model, url: buildRrUrl(m.model) })));
    }

    // hot_makers をRTの巡回先（manufacturersシート＋カテゴリ横断）と名前で突き合わせる
    async function buildRrHotEntries() {
        if (RR_HOT_MAKERS_MAX <= 0 || _rrHotMakers.length === 0) return [];
        const dynamic = await fetchDynamicMakers();
        const base = (dynamic && dynamic.length > 0) ? dynamic : STATIC_MAKERS;
        const byName = {};
        base.concat(STATIC_CATEGORIES).forEach(m => {
            if (m && m.name && m.url && !byName[m.name]) byName[m.name] = normalizeRtUrl(m.url);
        });
        const out = [];
        for (const h of _rrHotMakers) {
            if (out.length >= RR_HOT_MAKERS_MAX) break;
            if (byName[h.name]) out.push({ name: h.name, url: byName[h.name], kind: 'maker' });
        }
        return out;
    }

    async function loadRepeatTargets() {
        const list = await fetchRrList();
        if (!list || list.length === 0) {
            p1Log('RRリスト取得失敗（サーバー未起動 or rr_list.json未生成）→ メーカー巡回で代用');
            await loadMakers();
            return false;
        }
        _rrAll = list;
        try { _rrHotEntries = await buildRrHotEntries(); } catch (e) { _rrHotEntries = []; }
        _searchUrls = buildRrCycle();
        _activeTarget = 'repeat';
        p1Log(`RR対象: 全${list.length}件 / 今回の周: ${_searchUrls.length}件（うち当たりの多い巡回先${_rrHotEntries.length}か所）`);
        return true;
    }

    async function loadTargets() {
        if (wantRepeatThisCycle()) return loadRepeatTargets();
        return loadMakers();
    }

    // ── キャプチャデータ（ページ遷移を超えてlocalStorageで保持） ──────────────

    const _captures = {};

    function saveCaptures() {
        try { ls.set(P1_CAPTURES, JSON.stringify(_captures)); } catch (e) {}
    }

    function restoreCaptures() {
        try {
            const stored = JSON.parse(ls.get(P1_CAPTURES) || '{}');
            Object.entries(stored).forEach(([i, cap]) => { _captures[parseInt(i)] = cap; });
        } catch (e) {}
    }

    function allCaptured() {
        return _searchUrls.length > 0 && _searchUrls.every((_, i) => _captures[i]);
    }

    function clearCaptures() {
        ls.del(P1_CAPTURES);
        ls.del('mercari_api_shared_tpl');
        Object.keys(_captures).forEach(k => delete _captures[k]);
    }

    // ── fetch インターセプト（Mercari が fetch を使う場合の対応） ───────────────

    const _origFetch = window.fetch;
    window.fetch = async function (...args) {
        const url = typeof args[0] === 'string' ? args[0]
                  : (args[0] instanceof Request ? args[0].url : '');
        // 自前の fetchCategory 呼び出し、または対象外のURLはスルー
        if (_fetchInternal || !url.includes('entities:search')) {
            return _origFetch.apply(this, args);
        }
        const res = await _origFetch.apply(this, args);
        try {
            const clone = res.clone();
            const data = await clone.json();
            if (data && Array.isArray(data.items)) {
                const cursor = parseInt(ls.get(P1_CURSOR) || '0', 10);
                const init = args[1] || {};
                const method = (init.method) || (args[0] instanceof Request ? args[0].method : 'POST');
                const headers = {};
                const rawHeaders = init.headers || (args[0] instanceof Request ? args[0].headers : null);
                if (rawHeaders) {
                    if (rawHeaders instanceof Headers) rawHeaders.forEach((v, k) => { headers[k] = v; });
                    else Object.assign(headers, rawHeaders);
                }
                const body = typeof init.body === 'string' ? init.body
                           : (args[0] instanceof Request ? null : null);
                if (!_captures[cursor] && body !== null) {
                    _captures[cursor] = { url, method, headers, body };
                    saveCaptures();
                }
                if (body !== null) {
                    ls.set('mercari_api_shared_tpl', JSON.stringify({ url, method, headers, body }));
                }
                if (_resolve) { _resolve(data); _resolve = null; }
                else if (!_buffered) { _buffered = data; }
            }
        } catch (e) {}
        return res;
    };

    // ── XHR インターセプト（リクエスト内容も記録） ───────────────────────────

    let _resolve  = null;
    let _buffered = null;

    const _origOpen             = XMLHttpRequest.prototype.open;
    const _origSend             = XMLHttpRequest.prototype.send;
    const _origSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this._p1rUrl    = url.includes('entities:search') ? url : null;
        this._p1rMethod = method;
        return _origOpen.apply(this, [method, url, ...rest]);
    };

    XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
        if (this._p1rUrl) {
            if (!this._p1rHeaders) this._p1rHeaders = {};
            this._p1rHeaders[name] = value;
        }
        return _origSetRequestHeader.apply(this, [name, value]);
    };

    XMLHttpRequest.prototype.send = function (...args) {
        if (this._p1rUrl) {
            const capUrl     = this._p1rUrl;
            const capMethod  = this._p1rMethod || 'POST';
            const capHeaders = { ...(this._p1rHeaders || {}) };
            const capBody    = (typeof args[0] === 'string') ? args[0] : null;

            this.addEventListener('load', () => {
                try {
                    const data = JSON.parse(this.responseText);
                    if (data && Array.isArray(data.items)) {
                        const cursor = parseInt(ls.get(P1_CURSOR) || '0', 10);
                        if (!_captures[cursor] && capBody !== null) {
                            _captures[cursor] = { url: capUrl, method: capMethod, headers: capHeaders, body: capBody };
                            saveCaptures();
                        }
                        if (capBody !== null) {
                            ls.set('mercari_api_shared_tpl', JSON.stringify({ url: capUrl, method: capMethod, headers: capHeaders, body: capBody }));
                        }
                        if (_resolve) { _resolve(data); _resolve = null; }
                        else if (!_buffered) { _buffered = data; }
                    }
                } catch (e) {}
            });
        }
        return _origSend.apply(this, args);
    };

    function waitForXhr(ms) {
        return new Promise((ok, fail) => {
            if (_buffered) { const d = _buffered; _buffered = null; ok(d); return; }
            _resolve = ok;
            setTimeout(() => { _resolve = null; fail(new Error('timeout')); }, ms || 18000);
        });
    }

    // ── localStorage ─────────────────────────────────────────────────────────

    const ls = {
        get: k => localStorage.getItem(k),
        set: (k, v) => localStorage.setItem(k, v),
        del: k => localStorage.removeItem(k),
    };

    function p1Log(msg) {
        try {
            const log = JSON.parse(ls.get(P1_LOG) || '[]');
            const t = new Date().toTimeString().slice(0, 8);
            log.push(`${t} ${msg}`);
            if (log.length > 60) log.shift();
            ls.set(P1_LOG, JSON.stringify(log));
            ls.set(P1_HEARTBEAT, String(Date.now()));
        } catch (e) {}
    }

    function clearState() {
        [P1_MODE, P1_CURSOR, P1_FOUND, P1_PHASE].forEach(ls.del);
        clearCaptures();
    }

    function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

    function setTitle(msg) {
        try { document.title = msg; } catch (e) {}
    }

    function reportStatus(msg, phase, cursor, total) {
        _origFetch.call(window, 'http://localhost:8766/rt-status', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ msg, phase: phase || '', cursor: cursor || '', total: total || '' }),
        }).catch(() => {});
    }

    // ── アイテム処理・サーバー送信 ────────────────────────────────────────────

    // extra：{ fetch_ms（取得にかかった時間）, via（'rr_hot'＝RRの周に相乗りした巡回先） }（v3.38・サーバーの rt_source_daily 用）
    async function processItems(items, makerName, isRepeat, extra) {
        const formatted = items
            .map(item => ({
                name:  (isRepeat ? '[R] [RR] ' : '[R] ') + (item.name || ''),
                price: String(parseInt(item.price, 10) || 0),
                url:   `https://jp.mercari.com/item/${item.id}`,
                image: (item.thumbnails && item.thumbnails[0]) || '',
            }))
            .filter(i => i.name && parseInt(i.price) > 0);

        if (formatted.length === 0) return 0;

        try {
            // 2026-10-02修正：mercari_asin_checker.user.js（自動リサーチ側）は
            // { maker: name } を送っており、server.pyのTEST_RULE_MAKERS
            // （エレコム・サンワサプライ・アイ・オー・データ＝実験的緩和ルール適用対象）が
            // maker名の完全一致で判定される。RT側はmakerを一切送っていなかったため、
            // よりによってRT自身のメーカーリスト先頭3社であるこの3社が、RTだけ
            // 常に通常ルール（厳しい方）で判定され続け、ヒットを取りこぼしていた。
            const res  = await fetch(SERVER, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                // RRは型番検索なのでmakerは送らない（メーカー別の実験緩和ルールの対象外）
                body:    JSON.stringify(Object.assign(isRepeat
                    ? { items: formatted, source: 'realtime_repeat', maker: '' }
                    : { items: formatted, source: 'realtime', maker: makerName || '' }, extra || {})),
            });
            const data    = await res.json();
            const matches = data.matches || [];
            if (matches.length > 0) {
                p1Log(`  ★ヒット${matches.length}件: ${matches.map(m => m.model).join(', ')}`);
            }
            return matches.length;
        } catch (e) {
            p1Log(`  送信エラー: ${e.message}`);
            return 0;
        }
    }

    // 2026-11-13追加：型番収集サイクル用。URLのstatusをsold_outに差し替える
    // （buildBodyFromUrlがURLのstatusパラメータをそのまま見ているため、これだけで
    // 売り切れ商品のAPIリクエストに切り替わる）。
    function toSoldOutUrl(url) {
        try {
            const u = new URL(url);
            u.searchParams.set('status', 'sold_out');
            return u.toString();
        } catch (e) {
            return url;
        }
    }

    // 2026-11-13追加：型番収集サイクル用。/check-mercari（照合）の代わりに
    // /collect-items（新規型番の発見・mercariシート蓄積）へ送る。
    async function sendToCollectServer(items, makerName) {
        const formatted = items
            .map(item => ({
                name:   item.name || '',
                price:  String(parseInt(item.price, 10) || 0),
                url:    `https://jp.mercari.com/item/${item.id}`,
                source: makerName || '',
            }))
            .filter(i => i.name && parseInt(i.price) > 0);

        if (formatted.length === 0) return 0;

        try {
            const res  = await fetch(COLLECT_SERVER, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({ items: formatted }),
            });
            const data = await res.json();
            p1Log(`  [型番収集] ${makerName}: 新規${data.new_count ?? '?'}件 / 追加${data.add_count ?? '?'}件`);
            return data.new_count || 0;
        } catch (e) {
            p1Log(`  [型番収集] 送信エラー: ${e.message}`);
            return 0;
        }
    }

    // ── fetch 直接呼び出し（ページ遷移なし） ─────────────────────────────────

    async function fetchCategory(cap) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        _fetchInternal = true;
        try {
            const res = await _origFetch.call(window, cap.url, {
                method:      cap.method,
                headers:     cap.headers,
                credentials: 'include',
                body:        cap.body,
                signal:      controller.signal,
            });
            clearTimeout(timer);
            _fetchInternal = false;
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            if (!Array.isArray(data.items)) throw new Error('no items');
            return data;
        } catch (e) {
            clearTimeout(timer);
            _fetchInternal = false;
            throw e;
        }
    }

    // ── キャプチャフェーズ（初回のみ3カテゴリを1回ずつ遷移して記録） ─────────

    // 2026-10-20修正：brandId/categoryIdしか巡回先URLから反映しておらず、
    // item_condition_id（新品指定）・status・価格帯・keyword等は最初にテンプレートを
    // 取得した時の値のまま全メーカー・全カテゴリで使われ続けていた（mercari_asin_checker.user.js
    // のfetchCheckerItems()は巡回先ごとに全項目を正しく上書きしているのに、こちらは
    // 移植時にbrandId/categoryIdだけしか対応していなかった）。実機で「設定上のコンディションが
    // 新品以外の商品が多数ヒットに含まれる」という実害が確認されたため、AR側と同じ項目を
    // 巡回先URLから全て読み直して上書きするよう修正する。
    const STATUS_MAP_RT = { sold_out: 'STATUS_SOLD_OUT', on_sale: 'STATUS_ON_SALE' };

    function buildBodyFromUrl(templateBody, makerUrl, pageToken = '') {
        try {
            const body = JSON.parse(templateBody);
            const u = new URL(makerUrl);
            const sp = u.searchParams;
            const sc = body.searchCondition || {};

            const keyword        = sp.get('keyword') || '';
            const excludeKeyword = sp.get('exclude_keyword') || '';
            const brandId        = sp.get('brand_id');
            const categoryId     = sp.get('category_id');
            const priceMin       = sp.get('price_min') ? Number(sp.get('price_min')) : null;
            const priceMax       = sp.get('price_max') ? Number(sp.get('price_max')) : null;
            const apiStatus      = STATUS_MAP_RT[sp.get('status') || 'on_sale'] || 'STATUS_ON_SALE';

            sc.keyword = keyword;
            sc.excludeKeyword = excludeKeyword;
            sc.status = [apiStatus];

            ['brandId', 'brandIds'].forEach(k => { if (k in sc) sc[k] = []; });
            ['categoryId', 'categoryIds'].forEach(k => { if (k in sc) sc[k] = []; });
            if (brandId) {
                if ('brandId'  in sc) sc.brandId  = [brandId];
                if ('brandIds' in sc) sc.brandIds = [brandId];
            } else if (categoryId) {
                const cats = categoryId.split(',');
                if ('categoryId'  in sc) sc.categoryId  = cats;
                if ('categoryIds' in sc) sc.categoryIds = cats;
            }

            if (priceMin != null) sc.priceMin = priceMin; else delete sc.priceMin;
            if (priceMax != null) sc.priceMax = priceMax; else delete sc.priceMax;
            if (sp.get('item_condition_id')) {
                sc.itemConditionId = sp.get('item_condition_id').split(',').map(Number);
            } else {
                delete sc.itemConditionId;
            }
            if (sp.get('shipping_payer_id')) {
                sc.shippingPayerId = sp.get('shipping_payer_id').split(',').map(Number);
            } else {
                delete sc.shippingPayerId;
            }

            body.searchCondition = sc;
            body.pageToken = pageToken;
            return JSON.stringify(body);
        } catch (e) {
            return templateBody;
        }
    }

    // 2026-10-02追加：1メーカーあたり最大MAX_PAGESページまで遡って取得する。
    // mercari_asin_checker.user.js（クローラーリサーチ）と同じ
    // data.meta.nextPageToken方式。取得失敗時はそれまでに集めたitemsだけ返し、
    // 1メーカー分が丸ごと無駄にならないようにする。
    async function fetchCategoryPages(tpl, makerUrl, maxPages) {
        const allItems = [];
        let pageToken = '';
        for (let page = 0; page < maxPages; page++) {
            const body = buildBodyFromUrl(tpl.body, makerUrl, pageToken);
            const cap = { ...tpl, body };
            let data;
            try {
                data = await fetchCategory(cap);
            } catch (e) {
                // 1ページ目が失敗した場合のみ、呼び出し元（認証切れ検知）に投げる。
                // 2ページ目以降の失敗は、既に集めた1ページ目分だけでも活かす。
                if (page === 0) throw e;
                break;
            }
            const items = data.items || [];
            allItems.push(...items);

            const nextToken = (data.meta && data.meta.nextPageToken) || data.nextPageToken || '';
            if (!nextToken || items.length === 0) break;
            pageToken = nextToken;
            if (page < maxPages - 1) await sleep(PAGE_FETCH_DELAY);
        }
        // 2026-11-26修正：buildBodyFromUrl()が「item_types=mercari（個人出品のみ）」をAPIに渡しておらず、
        // RRの型番検索にメルカリShops（ショップ出品）が混ざっていた（11/1〜：RRのショップ出品157枚で当たり0・
        // 状態不明101枚。個人出品は91枚で当たり13枚＝14%）。個人出品のIDは「m＋数字」なので、それ以外を捨てる。
        if (new URL(makerUrl).searchParams.get('item_types') === 'mercari') {
            const before = allItems.length;
            const kept = allItems.filter(it => /^m\d+$/.test(String(it.id || '')));
            if (kept.length !== before) p1Log(`ショップ出品を除外: ${before - kept.length}件`);
            return kept;
        }
        return allItems;
    }

    async function runCapturePhase() {
        if (ls.get('mercari_api_shared_tpl')) {
            p1Log('テンプレート取得済み → ループ開始');
            ls.set(P1_PHASE, 'loop');
            ls.set(P1_CURSOR, '0');
            startLoopPhase();
            return;
        }

        setTitle(`📡 準備中 ${_searchUrls[0].name}`);
        showStatus(`[準備] ${_searchUrls[0].name} 認証取得中…（1ページのみ）`, '#5d4037');
        p1Log('capture: 認証テンプレート取得中');

        try {
            await waitForXhr(15000);
        } catch (e) {
            p1Log('capture タイムアウト → リトライ');
            reportStatus('タイムアウト リトライ', 'capture');
            window.location.href = _searchUrls[0].url;
            return;
        }

        p1Log('capture OK → ループ開始');
        reportStatus('認証取得完了 → ループ開始', 'capture');
        ls.set(P1_PHASE, 'loop');
        ls.set(P1_CURSOR, '0');
        startLoopPhase();
    }

    // ── ループフェーズ（ページ遷移なし・fetch直接） ───────────────────────────

    async function startLoopPhase() {
        const tplStr = ls.get('mercari_api_shared_tpl');
        if (!tplStr) {
            p1Log('テンプレートなし → 再キャプチャ');
            ls.set(P1_PHASE, 'capture');
            window.location.href = _searchUrls[0].url;
            return;
        }

        const tpl = JSON.parse(tplStr);
        p1Log('=== ループ開始（ナビなし）===');
        let _fetchErrors = 0;

        let isFirstCycle = true;
        while (ls.get(P1_MODE) === 'search') {
            // 2026-11-20追加：対象（メーカー巡回／リアルタイムリピート）の切り替えを周の頭で反映。
            // RRは周ごとにtier2の担当範囲をずらすため、毎周組み直す（初回は起動時に組んだものを使う）。
            // 2026-11-26：混合モードは周ごとにRR／RTが入れ替わる
            const wantRepeat = wantRepeatThisCycle();
            if (wantRepeat !== (_activeTarget === 'repeat')) {
                p1Log(`対象切り替え → ${wantRepeat ? 'リアルタイムリピート' : 'メーカー巡回'}${isMixTarget() ? '（混合）' : ''}`);
                if (wantRepeat) await loadRepeatTargets(); else await loadMakers();
            } else if (_activeTarget === 'repeat' && _rrAll && !isFirstCycle) {
                _searchUrls = buildRrCycle();
            }
            isFirstCycle = false;
            const isRepeat = _activeTarget === 'repeat';
            const label = isRepeat ? 'RR' : 'RT';

            const cycleCount = parseInt(ls.get(P1_CYCLE_COUNT) || '0', 10) + 1;
            ls.set(P1_CYCLE_COUNT, String(cycleCount));
            // 型番収集（売り切れ）サイクルはメーカー巡回のときだけ。RTの周の数で数える（2026-11-26）
            let isCollectCycle = false;
            if (!isRepeat) {
                const rtCount = parseInt(ls.get(P1_RT_CYCLE_COUNT) || '0', 10) + 1;
                ls.set(P1_RT_CYCLE_COUNT, String(rtCount));
                isCollectCycle = COLLECT_ENABLED && rtCount % COLLECT_EVERY_N_CYCLES === 0;
            }
            if (isCollectCycle) p1Log(`=== サイクル${cycleCount}: 型番収集モード（売り切れ）===`);
            const cycleStart = Date.now();

            for (let i = 0; i < _searchUrls.length; i++) {
                if (ls.get(P1_MODE) !== 'search') return;

                const targetUrl = isCollectCycle ? toSoldOutUrl(_searchUrls[i].url) : _searchUrls[i].url;
                // RRの周に相乗りした巡回先（v3.38）はRT扱いで送る（ページ数はRRと同じ1ページ）
                const entryRepeat = isRepeat && _searchUrls[i].kind !== 'maker';
                setTitle(`${isCollectCycle ? '📦' : '🔄'} ${label} ${i + 1}/${_searchUrls.length} ${_searchUrls[i].name}`);
                showStatus(`[${isCollectCycle ? 'C' : (isRepeat ? 'RR' : 'R')}] ${_searchUrls[i].name} ${isCollectCycle ? '収集' : '照合'}中…`, isCollectCycle ? '#e65100' : (isRepeat ? '#6a1b9a' : '#0d47a1'));
                p1Log(`fetch cat${i}${isCollectCycle ? '(sold_out)' : ''}`);

                let items = [];
                const fetchStart = Date.now();
                try {
                    items = await fetchCategoryPages(tpl, targetUrl, isRepeat ? RR_MAX_PAGES : MAX_PAGES);
                    _fetchErrors = 0;
                } catch (e) {
                    _fetchErrors++;
                    p1Log(`fetch cat${i} エラー(${_fetchErrors}回): ${e.message}`);
                    if (_fetchErrors >= 5 || /HTTP 4/.test(e.message)) {
                        p1Log('認証切れ → テンプレート破棄・再キャプチャ');
                        ls.del('mercari_api_shared_tpl');
                        ls.set(P1_PHASE, 'capture');
                        window.location.href = _searchUrls[0].url;
                        return;
                    }
                    await sleep(FETCH_DELAY);
                    continue;
                }

                p1Log(`cat${i} items=${items.length}`);
                let found = 0;
                if (isCollectCycle) {
                    try { found = await sendToCollectServer(items, _searchUrls[i].name); } catch (e) { p1Log(`collect error: ${e.message}`); }
                } else {
                    reportStatus(`${_searchUrls[i].name} ${items.length}件照合中`, 'loop');
                    const extra = { fetch_ms: Date.now() - fetchStart };
                    if (isRepeat && !entryRepeat) extra.via = 'rr_hot';
                    try { found = await processItems(items, _searchUrls[i].name, entryRepeat, extra); } catch (e) { p1Log(`processItems error: ${e.message}`); }
                }

                const total = parseInt(ls.get(P1_FOUND) || '0', 10) + found;
                ls.set(P1_FOUND, String(total));
                showStatus(
                    `[${isCollectCycle ? 'C' : 'R'}] ${_searchUrls[i].name}: ${isCollectCycle ? '新規' : 'ヒット'}${found}（累計${total}）`,
                    found > 0 ? '#1b5e20' : (isCollectCycle ? '#e65100' : '#0d47a1')
                );

                if (i < _searchUrls.length - 1) await sleep(FETCH_DELAY);
            }

            const total = ls.get(P1_FOUND) || '0';
            const cycleMin = ((Date.now() - cycleStart) / 60000).toFixed(1);
            p1Log(`cycle完了(${label}・${_searchUrls.length}件・${cycleMin}分) 累計${total}件 ${WAIT_MS / 1000}秒待機`);
            reportStatus(`${label} 1周完了 ${_searchUrls.length}件 ${cycleMin}分`, 'cycle');
            setTitle(`✅ ${label}完了 累計${total}件 | ${WAIT_MS / 1000}秒待機中`);
            showStatus(`${label} 1周完了（${cycleMin}分）累計${total}件 | ${WAIT_MS / 1000}秒後に再スキャン`, isRepeat ? '#6a1b9a' : '#0d47a1');
            if (isMixTarget()) ls.set(P1_MIX_COUNT, String(parseInt(ls.get(P1_MIX_COUNT) || '0', 10) + 1));
            await sleep(WAIT_MS);
        }
    }

    // ── ウォッチドッグ ────────────────────────────────────────────────────────

    function startWatchdog() {
        setInterval(() => {
            if (ls.get(P1_MODE) !== 'search') return;
            if (ls.get(P1_PHASE) !== 'loop') return;
            const lastHb = parseInt(ls.get(P1_HEARTBEAT) || '0', 10);
            if (lastHb > 0 && Date.now() - lastHb > WD_TIMEOUT) {
                p1Log('watchdog: 停止検知 → 再準備');
                clearCaptures();
                ls.del('mercari_api_shared_tpl');
                ls.set(P1_PHASE, 'capture');
                ls.set(P1_CURSOR, '0');
                // 2026-11-17: 別URL(_searchUrls[0].url)への移動だと移動先でスクリプトが
                // 再初期化されず停止する不具合を確認。手動F5で確実に直ったことから、
                // 「別ページへの移動」ではなく「今と同じURLへの再代入」に変更して揃える
                window.location.href = window.location.href;
            }
        }, 30000);
    }

    // ── UI ───────────────────────────────────────────────────────────────────

    // 2026-11-08：他スクリプトと合わせて画面各所にボタンが乱立していたため、右下の
    // 1つの丸いトグルボタンから開く共通パネルに統合する（他スクリプトが先に作っていれば
    // それを再利用。関数の実体は各スクリプトに複製している）。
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
    function _amacariGetStack() { return _amacariGetGroup('RT', 15); }

    let $status = null;

    function showStatus(msg, bg) {
        if (!$status) return;
        $status.textContent      = msg;
        $status.style.background = bg || '#424242';
    }

    function updateBtn(active) {
        const b = document.getElementById('p1r-btn');
        if (b) {
            const m = targetMode();
            const what = m === 'repeat' ? 'リアルタイムリピート' : m === 'mix' ? '混合リサーチ' : 'リアルタイムリサーチ';
            b.textContent      = active ? `■ ${what}停止` : `▶ ${what}開始`;
            b.style.background = active ? '#616161' : modeColor();
        }
        const t = document.getElementById('p1r-target-btn');
        if (t) {
            const m = targetMode();
            t.textContent      = m === 'repeat' ? '対象：リアルタイムリピート（RR）⇄'
                               : m === 'mix' ? `対象：混合（RR${MIX_RR_PER_RT}周＋RT1周）⇄` : '対象：メーカー巡回（RT）⇄';
            t.style.background = m === 'repeat' ? '#4a148c' : m === 'mix' ? '#004d40' : '#1a237e';
        }
    }

    // ページ初期化直後（広告枠の初期化タイミング）に一度だけ、見慣れないDOM要素を
    // 巻き込んで消す処理が走ることがあるため、「見張り役」で危険な時間帯が
    // 過ぎるのを確認してからボタン設置処理を呼ぶ（mercari_asin_checker.user.jsと同じ方式）
    function waitPastDangerWindow(cb) {
        const sentinel = document.createElement('div');
        sentinel.style.cssText = 'position:fixed;bottom:0;right:1px;width:1px;height:1px;opacity:0;pointer-events:none;';
        document.body.appendChild(sentinel);
        let done = false;
        function run() {
            if (done) return;
            done = true;
            cb();
        }
        const mo = new MutationObserver((mutations) => {
            for (const m of mutations) {
                if ([...m.removedNodes].includes(sentinel)) {
                    mo.disconnect();
                    setTimeout(run, 500);
                    return;
                }
            }
        });
        mo.observe(document.body, { childList: true });
        setTimeout(() => {
            mo.disconnect();
            if (document.body.contains(sentinel)) sentinel.remove();
            run();
        }, 6000);
    }

    // ── エントリポイント ──────────────────────────────────────────────────────

    restoreCaptures();  // ページロード時にキャプチャを復元

    // Escapeキーで即停止（ページ遷移中でも有効）
    window.addEventListener('keydown', e => {
        if (e.key === 'Escape' && ls.get(P1_MODE) === 'search') {
            clearState();
            console.log('[RT] Escapeキーで停止しました');
            reportStatus('Escapeキーで停止', 'stop');
        }
    });

    window.addEventListener('DOMContentLoaded', () => {
        // 2026-09-13修正：以前はここでページ読み込みのたびに無条件でmakersを
        // 先読みしていた（RTボタンを押した瞬間の体感速度のための最適化）。しかし
        // このスクリプトは@matchが全ページ（https://jp.mercari.com/*）のため、
        // 発掘リサーチ等の他のクローラーが多数のページを高速に遷移する間も
        // 毎回無関係にこの先読みが発火し、遷移の速さに負けて接続エラーになる
        // ことが頻発していた（実害はないが、サーバーコンソールに大量の
        // 「メーカーリスト取得失敗」ログが出て紛らわしいとユーザーが発見）。
        // 実際にRTを開始する各経路（759・767・787行目付近）には元々
        // 「無ければその場で取得する」フォールバックが用意されているため、
        // ここでの先読みを削除してもRT自体の動作に支障はない。
        startWatchdog();
        waitPastDangerWindow(async () => {
            if (document.getElementById('p1r-btn')) return;

            $status = document.createElement('div');
            $status.style.cssText = [
                'position:fixed', 'top:90px', 'right:8px', 'z-index:99998',
                'padding:7px 12px', 'border-radius:6px', 'font-size:11px',
                'color:#fff', 'max-width:300px', 'word-break:break-all',
                'pointer-events:none', 'box-shadow:0 2px 6px rgba(0,0,0,.4)',
                'line-height:1.5', 'background:#424242',
            ].join(';');
            document.body.appendChild($status);

            const btn = document.createElement('button');
            btn.id            = 'p1r-btn';
            btn.style.cssText = [
                'padding:9px 16px', 'border:none', 'border-radius:8px',
                'cursor:pointer', 'font-size:13px', 'font-weight:600',
                'color:#fff', 'box-shadow:0 2px 6px rgba(0,0,0,.4)', 'order:10',
            ].join(';');
            _amacariGetStack().appendChild(btn);

            // 2026-11-20追加：対象の切り替えボタン（メーカー巡回 ⇄ リアルタイムリピート）。
            // 実行中に押した場合は、今の周が終わった次の周から切り替わる。
            const targetBtn = document.createElement('button');
            targetBtn.id            = 'p1r-target-btn';
            targetBtn.style.cssText = [
                'padding:6px 12px', 'border:none', 'border-radius:8px',
                'cursor:pointer', 'font-size:12px', 'font-weight:600',
                'color:#fff', 'box-shadow:0 2px 6px rgba(0,0,0,.4)', 'order:11',
            ].join(';');
            targetBtn.onclick = () => {
                // 2026-11-26：メーカー巡回 → リアルタイムリピート → 混合 → メーカー巡回 … の順に切り替え
                const cur = targetMode();
                const next = cur === 'maker' ? 'repeat' : cur === 'repeat' ? 'mix' : 'maker';
                ls.set(P1_TARGET, next);
                if (next === 'mix') ls.set(P1_MIX_COUNT, '0');  // 混合はRRから始める
                const running = ls.get(P1_MODE) === 'search';
                if (!running) _searchUrls = [];  // 停止中なら次の開始時に組み直す
                updateBtn(running);
                showStatus(running ? `次の周から${modeLabel()}に切り替えます` : `対象：${modeLabel()}`, modeColor());
            };
            _amacariGetStack().appendChild(targetBtn);

            const active = ls.get(P1_MODE) === 'search';
            updateBtn(active);

            btn.onclick = async () => {
                if (ls.get(P1_MODE) === 'search') {
                    clearState();
                    updateBtn(false);
                    showStatus('停止しました', '#616161');
                } else {
                    clearState();
                    ls.set(P1_MODE,   'search');
                    ls.set(P1_CURSOR, '0');
                    ls.set(P1_FOUND,  '0');
                    ls.set(P1_PHASE,  'capture');
                    updateBtn(true);
                    if (_searchUrls.length === 0) {
                        showStatus(wantRepeatThisCycle() ? 'RRリスト読み込み中…' : 'メーカーリスト読み込み中…', '#424242');
                        await loadTargets();
                    }
                    window.location.href = _searchUrls[0].url;
                }
            };

            if (active) {
                if (_searchUrls.length === 0) await loadTargets();
                const phase = ls.get(P1_PHASE);
                if (phase === 'loop') {
                    startLoopPhase();
                } else {
                    if (window.location.href.includes('/search')) {
                        runCapturePhase();
                    } else {
                        const cursor = parseInt(ls.get(P1_CURSOR) || '0', 10);
                        const url = (_searchUrls[cursor] || _searchUrls[0] || FALLBACK_URLS[0]).url;
                        window.location.href = url;
                    }
                }
            } else if (new URLSearchParams(location.search).get('auto_realtime') === '1') {
                clearState();
                ls.set(P1_MODE,   'search');
                ls.set(P1_CURSOR, '0');
                ls.set(P1_FOUND,  '0');
                ls.set(P1_PHASE,  'capture');
                updateBtn(true);
                if (_searchUrls.length === 0) await loadTargets();
                window.location.href = _searchUrls[0].url;
            }
        });
    });

})();
