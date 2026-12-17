/**
 * WpTest.gs
 * 役割: LocalWP + ngrok 構成での WordPress REST API 接続を「段階的に」検証する
 *
 * 実装済み（T-27）:
 *   - testWordPressConnection() : STEP1〜4を順に実行し、どこで落ちたかを特定する
 *   - cleanupTestDrafts()       : テストで作成した下書きをまとめてゴミ箱へ移す
 *
 * なぜ段階テストが必要か:
 *   記事生成パイプライン（runPipeline）で一気に流すと、
 *   「Claudeの失敗」「ngrokの失敗」「WP認証の失敗」の区別がつかない。
 *   WordPress接続だけを切り出して検証することで、原因の切り分けコストを下げる。
 *
 * 実行方法:
 *   GASエディタで関数 testWordPressConnection を選んで「実行」
 *   または スプレッドシートのメニュー「記事生成ツール → ⑥WordPress接続テスト」
 */

/** テスト投稿のタイトルに付ける接頭辞（cleanupTestDrafts の検索キーにも使う） */
const WP_TEST_TITLE_PREFIX = '[接続テスト]';

/**
 * WordPress REST API への接続を4段階で検証する
 *
 * STEP 1: スクリプトプロパティの設定確認（WP_BASE_URL / WP_API_KEY）
 * STEP 2: REST APIへの疎通確認（GET /wp-json/）… ngrok・LocalWPが生きているか
 * STEP 3: 認証確認（GET /wp-json/wp/v2/users/me）… Basic認証が通るか
 * STEP 4: 下書き作成（POST /wp-json/wp/v2/posts）… 実際にdraftが作られるか
 *
 * どのSTEPで失敗しても、次に何を確認すべきかをログとダイアログに表示する
 */
function testWordPressConnection() {
  /** 実行ログを溜める配列（最後にまとめてダイアログ表示する） */
  const lines = [];

  /** ログを Logger と画面表示用配列の両方に出力する */
  const out = function (line) {
    lines.push(line);
    Logger.log(line);
  };

  out('===== WordPress接続テスト =====');

  // ------------------------------------------------------------
  // STEP 1: 設定確認
  // ------------------------------------------------------------
  let cfg;
  try {
    cfg = getWpConfig();
    out('[STEP 1] OK  設定読み込み成功');
    out('         WP_BASE_URL = ' + cfg.baseUrl);

    // Base64が「ユーザー名:パスワード」形式かを緩く検証する
    // （生パスワードをそのまま登録するミスが最も多いため）
    let decoded = '';
    try {
      decoded = Utilities.newBlob(Utilities.base64Decode(cfg.apiKey)).getDataAsString();
    } catch (e) {
      decoded = '';
    }
    if (decoded.indexOf(':') === -1) {
      out('         ⚠️ WP_API_KEY に ":" が含まれていません。');
      out('            btoa("ユーザー名:アプリケーションパスワード") の結果を設定してください。');
    } else {
      // パスワード部分はログに出さない（漏洩防止）
      out('         WP_API_KEY のユーザー名部分 = ' + decoded.split(':')[0]);
    }
  } catch (e) {
    out('[STEP 1] NG  ' + e.message);
    return showWpTestResult_(lines);
  }

  // ------------------------------------------------------------
  // STEP 2: 疎通確認（認証不要のエンドポイント）
  // ------------------------------------------------------------
  try {
    const res = callWordPressApi('/wp-json/', 'get');
    if (res.statusCode !== 200) {
      out('[STEP 2] NG  ' + buildWpErrorMessage(res));
      return showWpTestResult_(lines);
    }
    out('[STEP 2] OK  REST APIに到達しました');
    out('         サイト名 = ' + (res.body.name || '(不明)'));
    out('         サイトURL = ' + (res.body.url || '(不明)'));

    // WordPress側が認識しているURLと、GASが叩いているURLの不一致を警告する
    // 不一致のままだと wp-admin へのリンクがローカルURLになり、下書きを開けない
    if (res.body.url && res.body.url.indexOf(cfg.baseUrl) === -1) {
      out('         ⚠️ WordPressのサイトURLとWP_BASE_URLが一致していません。');
      out('            wp-config.php で WP_HOME / WP_SITEURL を ngrok URL に設定してください。');
    }
  } catch (e) {
    out('[STEP 2] NG  ' + e.message);
    return showWpTestResult_(lines);
  }

  // ------------------------------------------------------------
  // STEP 3: 認証確認
  // ------------------------------------------------------------
  try {
    const res = callWordPressApi('/wp-json/wp/v2/users/me', 'get');
    if (res.statusCode !== 200) {
      out('[STEP 3] NG  ' + buildWpErrorMessage(res));
      return showWpTestResult_(lines);
    }
    out('[STEP 3] OK  Basic認証に成功しました');
    out('         ログインユーザー = ' + (res.body.name || '(不明)') +
        ' (ID: ' + (res.body.id || '?') + ')');
  } catch (e) {
    out('[STEP 3] NG  ' + e.message);
    return showWpTestResult_(lines);
  }

  // ------------------------------------------------------------
  // STEP 4: 下書き作成
  // ------------------------------------------------------------
  try {
    const timestamp = Utilities.formatDate(
      new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss'
    );
    const draftUrl = saveToWordPress(
      WP_TEST_TITLE_PREFIX + ' ' + timestamp,
      'これはGASからWordPress REST APIへの接続を確認するためのテスト下書きです。\n' +
      '確認後は削除して問題ありません。'
    );
    out('[STEP 4] OK  下書きを作成しました');
    out('         編集URL = ' + draftUrl);
    out('');
    out('===== すべてのテストに成功しました =====');
    out('上記の編集URLをブラウザで開き、下書きが作成されていることを確認してください。');
  } catch (e) {
    out('[STEP 4] NG  ' + e.message);
    return showWpTestResult_(lines);
  }

  return showWpTestResult_(lines);
}

/**
 * テスト結果をダイアログ表示する（UIが使えない実行コンテキストではログのみ）
 *
 * @param {string[]} lines  出力行の配列
 * @private
 */
function showWpTestResult_(lines) {
  const text = lines.join('\n');
  try {
    SpreadsheetApp.getUi().alert(text);
  } catch (e) {
    // GASエディタからの直接実行やトリガー実行ではUIが使えない → ログのみで完結させる
    Logger.log('（UIが利用できないコンテキストのため、ダイアログ表示はスキップしました）');
  }
  return text;
}

/**
 * 接続テストで作成した下書き（タイトルが WP_TEST_TITLE_PREFIX で始まるもの）を
 * まとめてゴミ箱へ移す
 *
 * 誤削除を防ぐため、以下の二重条件を満たす投稿のみを対象にする:
 *   ① status が draft
 *   ② タイトルが「[接続テスト]」で始まる
 *
 * @returns {number} ゴミ箱へ移した件数
 */
function cleanupTestDrafts() {
  const res = callWordPressApi(
    '/wp-json/wp/v2/posts?status=draft&per_page=100&context=edit', 'get'
  );

  if (res.statusCode !== 200) {
    throw new Error(buildWpErrorMessage(res));
  }

  const targets = (res.body || []).filter(function (post) {
    const title = post.title && post.title.raw ? post.title.raw : '';
    return title.indexOf(WP_TEST_TITLE_PREFIX) === 0;
  });

  if (targets.length === 0) {
    Logger.log('cleanupTestDrafts(): 削除対象のテスト下書きはありませんでした。');
    return 0;
  }

  let deleted = 0;
  targets.forEach(function (post) {
    // force=true を付けないため、完全削除ではなくゴミ箱へ移動する（復元可能）
    const delRes = callWordPressApi(
      '/wp-json/wp/v2/posts/' + post.id, 'delete'
    );
    if (delRes.statusCode === 200) {
      deleted++;
      Logger.log('cleanupTestDrafts(): 投稿ID ' + post.id + ' をゴミ箱へ移しました。');
    } else {
      Logger.log(
        'cleanupTestDrafts(): 投稿ID ' + post.id + ' の削除に失敗しました: ' +
        buildWpErrorMessage(delRes)
      );
    }
  });

  Logger.log('cleanupTestDrafts(): ' + deleted + '件をゴミ箱へ移しました。');
  return deleted;
}
