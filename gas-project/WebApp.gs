/**
 * WebApp.gs
 * 役割: GAS Webアプリのルーティングと、スクリプトプロパティ検証関数を提供する
 *
 * 実装済み（Phase 1）:
 *   - checkProperties() : 4つのスクリプトプロパティの存在確認（T-02）
 *
 * 更新（QA修正）:
 *   - 🟡-03: checkProperties() のエラーメッセージに「または値が空」を追記
 *             （!props.getProperty(key) は空文字 '' も未設定と判定するため）
 *
 * 実装済み（Phase 3）:
 *   - doPost() : アクション別ルーティング（addKeyword / getKeywords / getStatus）（T-12）
 *     ※ 🔴-03 修正（QA②）: 'generateArticle' アクションを廃止
 *        同機能は google.script.run.generateArticleForRow(rowIndex) で提供しており、
 *        doPost 経由は重複エンドポイント。外部からの不正 POST を塞くために削除。
 *
 * 実装済み（Phase 4）:
 *   - doGet()  : index.html をテンプレート評価して返す（T-11）
 *   - Webアプリ用API（google.script.run から呼ばれる）（T-14）
 *       getStatusCounts()            ステータス別件数
 *       getRecentHistory()           生成履歴（新しい順）
 *       getDashboardData()           上記2つをまとめて返す（往復削減）
 *       generateNextPendingArticle() 未処理の先頭1件を生成
 *       generateArticleForRow()      指定行を生成（T-15用）
 *       getConnectionStatus()        Claude / WordPress の接続状態
 *   - キーワード一覧画面用API（T-15）
 *       getKeywordList()             一覧データ + 更新日時列の有無（T-29/T-30で title を追加）
 *       addKeyword()                 キーワードを1行追加（未処理で初期化）
 *
 * 追加（T-29〜T-31: 記事一覧・生成履歴・設定画面）:
 *   - getSettings()        : 設定画面用。スクリプトプロパティをマスク済みで返す
 *   - updateClaudeModel()  : CLAUDE_MODEL のみを許可リスト方式で更新する
 *
 * 更新（日時フォーマット統一）:
 *   - readKeywordRows_() の updatedAt 取得を formatDateTime()（Code.gs）でラップ
 *     → Date オブジェクトが残存する旧データも 'yyyy-MM-dd HH:mm' 形式で返すようになった
 *
 * 更新（QA②修正 T-34）:
 *   - 🔴-03: doPost() から 'generateArticle' ケースを削除（重複エンドポイント廃止）
 *   - 🟡-01: updateClaudeModel() に typeof チェックと trim() を追加
 *
 * APIキー管理の方針:
 *   - anon key 相当のもの: 今案件では存在しない（GAS内部で処理完結）
 *   - service_role key 相当: CLAUDE_API_KEY / WP_API_KEY → 絶対にコード内にハードコードしない
 *     → PropertiesService.getScriptProperties().getProperty() でのみ取得する
 */

// ============================================================
// T-02: スクリプトプロパティ検証
// ============================================================

/**
 * 必須スクリプトプロパティ4つの存在を確認する
 * 欠落しているキーがあれば、そのキー名を含むエラーメッセージを throw する
 * カスタムメニュー「設定確認」(Menu.gs) から呼び出される
 *
 * 必須プロパティ:
 *   - CLAUDE_API_KEY  : Claude API の認証キー（sk-ant-...）
 *   - CLAUDE_MODEL    : 使用するClaudeモデル名（例: claude-haiku-4-5）
 *   - WP_BASE_URL     : WordPressサイトのベースURL
 *   - WP_API_KEY      : WordPress Application Password（Base64エンコード済み）
 *
 * @throws {Error} 欠落キー名（または空文字キー名）を含むエラーメッセージ
 */
function checkProperties() {
  const props = PropertiesService.getScriptProperties();

  /** 必須プロパティキーの一覧 */
  const REQUIRED_KEYS = [
    'CLAUDE_API_KEY',
    'CLAUDE_MODEL',
    'WP_BASE_URL',
    'WP_API_KEY',
  ];

  // !props.getProperty(key) は null（未登録）と ''（空文字）の両方を未設定と判定する
  const missingKeys = REQUIRED_KEYS.filter(
    (key) => !props.getProperty(key)
  );

  if (missingKeys.length > 0) {
    // 🟡-03 修正: 「未設定です」→「未設定（または値が空）です」に変更
    //             キー名を登録済みでも値が空文字だとこのチェックに引っかかるため
    //             ユーザーが「登録したのに」と混乱しないよう明記する
    throw new Error(
      '以下のスクリプトプロパティが未設定（または値が空）です:\n' +
        missingKeys.join(', ') +
        '\n\nGASエディタ「プロジェクトの設定」→「スクリプトプロパティ」から登録してください。'
    );
  }

  Logger.log('checkProperties(): すべてのプロパティを確認しました。');
}

// ============================================================
// T-11: doGet（Webアプリのエントリーポイント）
// ============================================================

/**
 * GAS Webアプリの GET リクエストハンドラー
 * index.html をテンプレートとして評価し、SPA画面を返す
 *
 * 実装上のポイント:
 *   - createTemplateFromFile() を使う理由:
 *       index.html 内の <?!= include('stylesheet') ?> を展開するため。
 *       createHtmlOutputFromFile() ではスクリプトレットが評価されない。
 *   - addMetaTag('viewport', ...) が必須な理由:
 *       GASのHTMLサンドボックスは HTML内に書いた <meta> タグを除去する。
 *       この指定がないとモバイルでレスポンシブが効かない。
 *   - XFrameOptionsMode.ALLOWALL:
 *       スプレッドシートのサイドバーや外部ページへの埋め込みを許可する。
 *
 * @param {GoogleAppsScript.Events.DoGet} e  GASが渡すリクエストイベント（未使用だが将来のパラメータ対応用に受ける）
 * @returns {GoogleAppsScript.HTML.HtmlOutput}
 */
function doGet(e) {
  const template = HtmlService.createTemplateFromFile('index');

  // テンプレート側で参照する初期値を渡す
  // （画面表示前に確定できる値はサーバー側で埋めることで初期表示のチラつきを防ぐ）
  template.appTitle = 'ブログ記事自動生成ツール';

  return template
    .evaluate()
    .setTitle('ブログ記事自動生成ツール')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1.0')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// ============================================================
// T-12: doPost（アクション別ルーティング）
// ============================================================

/**
 * GAS Webアプリの POST リクエストハンドラー
 * リクエストボディの action フィールドで処理を振り分ける
 *
 * 受け付けるアクション:
 *   - 'addKeyword'      : キーワード管理シートに1行追加する（mainKeyword 必須）
 *   - 'getKeywords'     : キーワード管理シートの全データを返す
 *   - 'getStatus'       : ステータスサマリー（件数）を返す
 *
 * ※ 🔴-03 修正（QA②）: 'generateArticle' アクションを廃止。
 *    記事生成は google.script.run.generateArticleForRow(rowIndex) のみで提供する。
 *    doPost 経由の重複エンドポイントを塞ぐことで、外部からの不正 POST を防ぐ。
 *
 * @param {GoogleAppsScript.Events.DoPost} e  GASが渡すリクエストイベント
 * @returns {GoogleAppsScript.Content.TextOutput} JSON レスポンス
 */
function doPost(e) {
  // レスポンスヘルパー: JSON文字列を ContentService で返す
  const jsonResponse = function (obj) {
    return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
      ContentService.MimeType.JSON
    );
  };

  try {
    // リクエストボディを JSON としてパースする
    const body = JSON.parse(e.postData.contents);
    const action = body.action;
    const params = body.params || {};

    Logger.log('doPost(): action=' + action + ' params=' + JSON.stringify(params));

    switch (action) {

      // ----------------------------------------------------------------
      // addKeyword: キーワード管理シートへの1行追加
      // ----------------------------------------------------------------
      case 'addKeyword': {
        const mainKeyword   = String(params.mainKeyword   || '').trim();
        const subKeyword    = String(params.subKeyword    || '').trim();
        const searchIntent  = String(params.searchIntent  || '').trim();
        const referenceName = String(params.referenceName || '').trim();
        const templateName  = String(params.templateName  || '').trim();

        if (!mainKeyword) {
          return jsonResponse({
            status: 'error',
            message: 'mainKeyword は必須です。',
          });
        }

        const ss    = SpreadsheetApp.getActiveSpreadsheet();
        const sheet = ss.getSheetByName(SHEET_NAMES.KEYWORDS);
        if (!sheet) {
          return jsonResponse({
            status: 'error',
            message: 'シート「' + SHEET_NAMES.KEYWORDS + '」が見つかりません。先に初回セットアップを実行してください。',
          });
        }

        // 追加行のデータを EXPECTED_HEADERS の列順で組み立てる
        // getColIndex で各列番号を取得して正確な位置に書き込む
        const lastRow     = sheet.getLastRow();
        const newRowIndex = lastRow + 1;

        // 新行を1行分追加する（既存列数に合わせてメタディスクリプション列まで空文字で初期化）
        const totalCols = sheet.getLastColumn();
        const emptyRow  = new Array(totalCols).fill('');

        // 各列を getColIndex 経由で正確な位置にセット（列位置ハードコード禁止）
        emptyRow[getColIndex(sheet, 'キーワード')          - 1] = mainKeyword;
        emptyRow[getColIndex(sheet, 'サブキーワード')      - 1] = subKeyword;
        emptyRow[getColIndex(sheet, '検索意図')            - 1] = searchIntent;
        emptyRow[getColIndex(sheet, '参考記事名')          - 1] = referenceName;
        emptyRow[getColIndex(sheet, '構成テンプレート名')  - 1] = templateName;
        emptyRow[getColIndex(sheet, 'ステータス')          - 1] = STATUS.PENDING;

        sheet.getRange(newRowIndex, 1, 1, totalCols).setValues([emptyRow]);
        SpreadsheetApp.flush();

        Logger.log(
          'doPost(addKeyword): 行 ' + newRowIndex + ' にキーワード「' + mainKeyword + '」を追加しました。'
        );

        return jsonResponse({
          status: 'success',
          rowIndex: newRowIndex,
        });
      }

      // ----------------------------------------------------------------
      // getKeywords: キーワード管理シートの全データ取得
      // ----------------------------------------------------------------
      case 'getKeywords': {
        const ss    = SpreadsheetApp.getActiveSpreadsheet();
        const sheet = ss.getSheetByName(SHEET_NAMES.KEYWORDS);
        if (!sheet) {
          return jsonResponse({
            status: 'error',
            message: 'シート「' + SHEET_NAMES.KEYWORDS + '」が見つかりません。先に初回セットアップを実行してください。',
          });
        }

        const lastRow = sheet.getLastRow();
        const lastCol = sheet.getLastColumn();

        if (lastRow < 1 || lastCol < 1) {
          // シートが空の場合は空配列を返す
          return jsonResponse({ status: 'success', data: [], headers: [] });
        }

        // 1行目: ヘッダー
        const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(String);

        // 2行目〜最終行: データ行（空セルは空文字として返す）
        let data = [];
        if (lastRow >= 2) {
          data = sheet
            .getRange(2, 1, lastRow - 1, lastCol)
            .getValues()
            .map((row) => row.map((cell) => (cell === null || cell === undefined ? '' : cell)));
        }

        Logger.log(
          'doPost(getKeywords): ' + data.length + '行のデータを取得しました。'
        );

        return jsonResponse({ status: 'success', data: data, headers: headers });
      }

      // ----------------------------------------------------------------
      // getStatus: ステータス別件数集計
      // ----------------------------------------------------------------
      case 'getStatus': {
        const ss    = SpreadsheetApp.getActiveSpreadsheet();
        const sheet = ss.getSheetByName(SHEET_NAMES.KEYWORDS);
        if (!sheet) {
          return jsonResponse({
            status: 'error',
            message: 'シート「' + SHEET_NAMES.KEYWORDS + '」が見つかりません。先に初回セットアップを実行してください。',
          });
        }

        // ステータス初期値（全ステータスを0で初期化しておく）
        const counts = {
          [STATUS.PENDING]:    0,
          [STATUS.GENERATING]: 0,
          [STATUS.DONE]:       0,
          [STATUS.POSTED]:     0,
          [STATUS.ERROR]:      0,
        };

        const lastRow = sheet.getLastRow();

        if (lastRow >= 2) {
          // ステータス列番号を取得してその列のみ読み込む（全列取得より高速）
          const statusCol    = getColIndex(sheet, 'ステータス');
          const statusValues = sheet
            .getRange(2, statusCol, lastRow - 1, 1)
            .getValues();

          statusValues.forEach(function (row) {
            const val = String(row[0] || '').trim();
            if (counts.hasOwnProperty(val)) {
              counts[val]++;
            }
          });
        }

        Logger.log('doPost(getStatus): ' + JSON.stringify(counts));

        return jsonResponse({ status: 'success', counts: counts });
      }

      // ----------------------------------------------------------------
      // 未知のアクション
      // ----------------------------------------------------------------
      default: {
        Logger.log('doPost(): 未知のアクション「' + action + '」を受信しました。');
        return jsonResponse({
          status: 'error',
          message: '未知のaction: ' + action,
        });
      }
    }

  } catch (e) {
    // 予期しないエラー（JSONパース失敗・シート操作エラー等）
    Logger.log('doPost() で予期しないエラーが発生しました: ' + e.stack);
    return jsonResponse({
      status: 'error',
      message: e.message,
    });
  }
}

// ============================================================
// T-14: Webアプリ用API（google.script.run から呼ばれる関数群）
// ============================================================
//
// 設計方針:
//   - 戻り値は JSON シリアライズ可能な値のみ（google.script.run の制約）
//   - 失敗時は throw する（クライアント側の withFailureHandler が受け取る）
//     doPost の {status:'error'} 方式とは異なる点に注意。
//     google.script.run は throw を失敗として扱うため、こちらが正しい作法。
//
// 命名について:
//   Claude API 呼び出し関数 generateArticle() が Code.gs に既にあるため、
//   Webアプリ用の生成関数は generateNextPendingArticle() という別名にしている。
//   GAS は全ファイルが同一グローバル名前空間で、同名関数は後勝ちで上書きされる。
//
// ============================================================

/**
 * キーワード管理シートを取得する（存在しない場合は分かりやすいエラーを投げる）
 *
 * @returns {GoogleAppsScript.Spreadsheet.Sheet}
 * @throws {Error} シートが存在しない場合
 * @private
 */
function getKeywordSheet_() {
  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.KEYWORDS);

  if (!sheet) {
    throw new Error(
      'シート「' + SHEET_NAMES.KEYWORDS + '」が見つかりません。' +
      'スプレッドシートのメニュー「記事生成ツール → ①初回セットアップ実行」を実行してください。'
    );
  }
  return sheet;
}

/**
 * キーワード管理シートの全データ行を、扱いやすいオブジェクト配列にして返す
 * 列の並び順に依存しないよう、すべて getColIndex 経由で参照する
 *
 * 更新（日時フォーマット統一）:
 *   updatedAt の取得に formatDateTime()（Code.gs）を使用するよう変更。
 *   セルに Date オブジェクトが残存する旧データ（"Mon Jul 27 2026..." 形式）も
 *   'yyyy-MM-dd HH:mm' に変換して返す。新データ（文字列）も同様にフォーマットされる。
 *
 * @returns {Array<Object>} [{rowIndex, keyword, subKeyword, searchIntent, status, title, wpUrl, updatedAt}, ...]
 * @throws {Error} シートが存在しない場合
 * @private
 */
function readKeywordRows_() {
  const sheet   = getKeywordSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return []; // ヘッダーのみ = データなし

  const colKeyword      = getColIndex(sheet, 'キーワード');
  const colSubKeyword   = getColIndex(sheet, 'サブキーワード');
  const colSearchIntent = getColIndex(sheet, '検索意図');
  const colStatus       = getColIndex(sheet, 'ステータス');
  const colTitle        = getColIndex(sheet, 'タイトル');
  const colWpUrl        = getColIndex(sheet, 'WordPress URL');
  // T-20: 参考記事名（D列）・構成テンプレート名（E列）。行ごとドロップダウンの現在値表示に使う
  const colReference    = getColIndex(sheet, '参考記事名');
  const colTemplate     = getColIndex(sheet, '構成テンプレート名');
  // 更新日時は後から追加した列のため、未同期の環境でも落ちないよう Safe 版で取得する
  const colUpdatedAt    = getColIndexSafe(sheet, '更新日時');
  // T-17: メタディスクリプション列。既存 I列だが、旧環境で未同期でも落ちないよう Safe 版で取得する
  const colMetaDescription = getColIndexSafe(sheet, 'メタディスクリプション');

  const values = sheet
    .getRange(2, 1, lastRow - 1, sheet.getLastColumn())
    .getValues();

  return values.map(function (row, i) {
    return {
      rowIndex:     i + 2, // 2行目始まりの実際の行番号
      keyword:      String(row[colKeyword      - 1] || '').trim(),
      subKeyword:   String(row[colSubKeyword   - 1] || '').trim(),
      searchIntent: String(row[colSearchIntent - 1] || '').trim(),
      status:       String(row[colStatus       - 1] || '').trim() || STATUS.PENDING,
      title:        String(row[colTitle        - 1] || '').trim(),
      wpUrl:        String(row[colWpUrl        - 1] || '').trim(),
      // formatDateTime() で Date オブジェクト（旧データ）と文字列（新データ）の両方を
      // 'yyyy-MM-dd HH:mm' 形式に統一する。列が未追加の場合は空文字を返す。
      updatedAt:    colUpdatedAt > 0 ? formatDateTime(row[colUpdatedAt - 1]) : '',
      // T-17: 記事一覧カードで表示するメタディスクリプション。
      // 列未追加の旧環境、または未生成の行は空文字を返す（画面側は空なら要素自体を出さない）
      metaDescription: colMetaDescription > 0 ? String(row[colMetaDescription - 1] || '').trim() : '',
      // T-20: 行ごとドロップダウンの現在値表示。未選択の行は空文字（＝デフォルトフォールバック）
      referenceName: String(row[colReference - 1] || '').trim(),
      templateName:  String(row[colTemplate  - 1] || '').trim(),
    };
  });
}

/**
 * 「更新日時」列がシートに存在するかを返す
 *
 * この列は T-13 で後から追加したため、メニュー②「シート構造を最新に更新」を
 * 実行していない環境では存在しない。その場合 updatedAt が常に空になり
 * 画面上「—」しか出ないので、原因を画面から案内できるようにする
 *
 * @returns {boolean}
 * @private
 */
function hasUpdatedAtColumn_() {
  return getColIndexSafe(getKeywordSheet_(), '更新日時') > 0;
}

/**
 * ステータス別の件数を集計して返す
 * Webアプリのステータスカード4枚とエラーバナーが参照する
 *
 * @returns {Object} {'未処理': n, '生成中': n, '完了': n, '投稿済み': n, 'エラー': n}
 */
function getStatusCounts() {
  const counts = {};
  counts[STATUS.PENDING]    = 0;
  counts[STATUS.GENERATING] = 0;
  counts[STATUS.DONE]       = 0;
  counts[STATUS.POSTED]     = 0;
  counts[STATUS.ERROR]      = 0;

  readKeywordRows_().forEach(function (row) {
    // T-22: 細分化ステータス（「エラー：APIエラー」「エラー：WP保存失敗」）も
    //       既存の「エラー」枠にまとめて集計する（画面のステータスカードは1つのため）
    //       定義済みステータス以外の値（手入力の揺れ等）は集計対象外にする
    if (row.status.indexOf('エラー') === 0) {
      counts[STATUS.ERROR]++;
    } else if (counts.hasOwnProperty(row.status)) {
      counts[row.status]++;
    }
  });

  Logger.log('getStatusCounts(): ' + JSON.stringify(counts));
  return counts;
}

/**
 * 生成履歴（最近更新された順）を返す
 * 更新日時が未記録の行は末尾へ回す
 *
 * @param {number} [limit]  取得件数の上限（既定5件）
 * @returns {Array<Object>} [{keyword, status, updatedAt, wpUrl}, ...]
 */
function getRecentHistory(limit) {
  const max  = limit && limit > 0 ? limit : 5;
  const rows = readKeywordRows_();

  // 更新日時は 'yyyy-MM-dd HH:mm' 形式の文字列なので辞書順＝時系列順になる
  rows.sort(function (a, b) {
    if (a.updatedAt === b.updatedAt) return a.rowIndex - b.rowIndex;
    if (!a.updatedAt) return 1;  // 未記録は後ろへ
    if (!b.updatedAt) return -1;
    return a.updatedAt < b.updatedAt ? 1 : -1; // 新しい順
  });

  return rows.slice(0, max).map(function (row) {
    return {
      keyword:   row.keyword,
      status:    row.status,
      updatedAt: row.updatedAt,
      wpUrl:     row.wpUrl,
    };
  });
}

/**
 * ダッシュボードの初期表示に必要なデータをまとめて返す
 * 件数と履歴を別々に呼ぶと google.script.run の往復が2回になるため1関数にまとめる
 *
 * @returns {{counts: Object, history: Array<Object>}}
 */
function getDashboardData() {
  const warnings = [];

  // 「更新日時」列が未追加だと履歴の日時が常に「—」になる。
  // 原因が画面から分からないため、警告として返して画面に案内を出す
  if (!hasUpdatedAtColumn_()) {
    warnings.push(
      'シートに「更新日時」列がありません。スプレッドシートのメニュー' +
      '「記事生成ツール → ②シート構造を最新に更新」を実行してください。'
    );
  }

  return {
    counts:   getStatusCounts(),
    history:  getRecentHistory(5),
    warnings: warnings,
  };
}

/**
 * 未処理のキーワードのうち、最も上の行を1件生成する
 * Webアプリのクイックアクション「新しい記事を生成」から呼ばれる
 *
 * 失敗時は throw する（クライアントの withFailureHandler がエラートーストを出す）
 *
 * @returns {{rowIndex: number, keyword: string, title: string, wpUrl: string}}
 * @throws {Error} 未処理キーワードがない場合、または生成に失敗した場合
 */
function generateNextPendingArticle() {
  const rows = readKeywordRows_();

  // キーワードが入力済みで、ステータスが「未処理」の最初の行を対象にする
  const target = rows.filter(function (row) {
    return row.keyword && row.status === STATUS.PENDING;
  })[0];

  if (!target) {
    throw new Error(
      '未処理のキーワードがありません。「キーワード一覧」から追加してください。'
    );
  }

  Logger.log(
    'generateNextPendingArticle(): 行' + target.rowIndex +
    '「' + target.keyword + '」の生成を開始します。'
  );

  // runPipeline は throw せず結果オブジェクトを返す設計のため、成否を自前で判定する
  const result = runPipeline(target.rowIndex);

  if (!result.ok) {
    throw new Error(
      '「' + target.keyword + '」の生成に失敗しました。\n' + result.error
    );
  }

  return {
    rowIndex: result.rowIndex,
    keyword:  result.keyword,
    title:    result.title,
    wpUrl:    result.wpUrl,
  };
}

/**
 * 指定した行のキーワードを生成する（T-15のキーワード一覧の行ごとの生成ボタン用）
 *
 * @param {number} rowIndex  対象行（2以上）
 * @returns {{rowIndex: number, keyword: string, title: string, wpUrl: string}}
 * @throws {Error} 行番号が不正な場合、または生成に失敗した場合
 */
function generateArticleForRow(rowIndex) {
  const target = Number(rowIndex);

  if (!target || target < 2) {
    throw new Error('行番号が不正です（2以上の整数を指定してください）。');
  }

  const result = runPipeline(target);

  if (!result.ok) {
    throw new Error(
      '行' + target + ' の生成に失敗しました。\n' + result.error
    );
  }

  return {
    rowIndex: result.rowIndex,
    keyword:  result.keyword,
    title:    result.title,
    wpUrl:    result.wpUrl,
  };
}

// ============================================================
// T-15: キーワード一覧画面用API
// ============================================================

/**
 * キーワード一覧画面に表示するデータを返す
 *
 * T-29/T-30 対応で title フィールドを追加:
 *   記事一覧ではタイトルをカード見出しに、履歴テーブルでは
 *   「タイトルがあればタイトル、なければキーワード」の表示に使う
 *
 * @returns {{rows: Array<Object>, hasUpdatedAt: boolean}}
 *          rows: [{rowIndex, keyword, subKeyword, status, title, updatedAt, wpUrl}, ...]
 *          hasUpdatedAt: 「更新日時」列が存在するか（false なら画面に案内を出す）
 */
function getKeywordList() {
  const rows = readKeywordRows_().map(function (row) {
    return {
      rowIndex:   row.rowIndex,
      keyword:    row.keyword,
      subKeyword: row.subKeyword,
      status:     row.status,
      title:      row.title,      // T-29/T-30: 記事一覧・履歴テーブルで使用
      updatedAt:  row.updatedAt,
      wpUrl:      row.wpUrl,
      metaDescription: row.metaDescription, // T-17: 記事一覧カードで使用
      referenceName:   row.referenceName,   // T-20: 行ごとドロップダウンの現在値表示
      templateName:    row.templateName,    // T-20: 同上
    };
  });

  Logger.log('getKeywordList(): ' + rows.length + '件を返します。');

  return {
    rows: rows,
    hasUpdatedAt: hasUpdatedAtColumn_(),
  };
}

/**
 * キーワード管理シートに1行追加する
 * ステータスは「未処理」で初期化し、更新日時に登録時刻を記録する
 *
 * メインキーワードの重複は許可する（同じキーワードでもサブキーワード・
 * 検索意図の組み合わせが違えば別の記事になるため）
 *
 * @param {Object} params  { keyword, subKeyword, searchIntent }
 * @returns {{rowIndex: number, keyword: string}}
 * @throws {Error} キーワードが未入力の場合
 */
function addKeyword(params) {
  const input        = params || {};
  const keyword      = String(input.keyword      || '').trim();
  const subKeyword   = String(input.subKeyword   || '').trim();
  const searchIntent = String(input.searchIntent || '').trim();

  // 必須チェック（画面側でも検証するが、サーバー側でも必ず行う。
  // 画面のJSは改変可能なため、サーバー側の検証を最終防衛線とする）
  if (!keyword) {
    throw new Error('キーワードを入力してください。');
  }

  const sheet = getKeywordSheet_();

  // メインキーワードの重複は許可する。
  // 同じキーワードでもサブキーワード・検索意図が違えば別の記事になるため、
  // 重複を拒否すると正当なパターン違いの登録まで塞いでしまう。

  // 追記位置は最終行の次。列位置は必ず getColIndex 経由で求める
  const newRowIndex = sheet.getLastRow() + 1;
  const totalCols   = sheet.getLastColumn();
  const rowValues   = new Array(totalCols).fill('');

  rowValues[getColIndex(sheet, 'キーワード')     - 1] = keyword;
  rowValues[getColIndex(sheet, 'サブキーワード') - 1] = subKeyword;
  rowValues[getColIndex(sheet, '検索意図')       - 1] = searchIntent;
  rowValues[getColIndex(sheet, 'ステータス')     - 1] = STATUS.PENDING;

  // 更新日時は後から追加した列のため、存在する場合のみ書き込む
  const colUpdatedAt = getColIndexSafe(sheet, '更新日時');
  if (colUpdatedAt > 0) {
    // Dateオブジェクトのままだとロケール変換バグを招くため文字列で保存する
    rowValues[colUpdatedAt - 1] =
      Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
  }

  sheet.getRange(newRowIndex, 1, 1, totalCols).setValues([rowValues]);
  SpreadsheetApp.flush();

  Logger.log(
    'addKeyword(): 行' + newRowIndex + ' に「' + keyword + '」を追加しました。'
  );

  return { rowIndex: newRowIndex, keyword: keyword };
}

/**
 * Claude API / WordPress API の接続状態を返す
 * サイドバーの「APIステータス」表示に使う
 *
 * Claude API はキーの存在確認のみ行う（実際に呼ぶと課金と待ち時間が発生するため）
 * WordPress API は /wp-json/ への軽いGETで実際に疎通確認する
 *
 * @returns {{claude: {ok: boolean, label: string}, wordpress: {ok: boolean, label: string}}}
 */
function getConnectionStatus() {
  const props  = PropertiesService.getScriptProperties();
  const status = {
    claude:    { ok: false, label: '未設定' },
    wordpress: { ok: false, label: '未設定' },
  };

  // ---- Claude: プロパティの有無のみ確認する ----
  const apiKey = props.getProperty('CLAUDE_API_KEY');
  const model  = props.getProperty('CLAUDE_MODEL');
  if (apiKey && model) {
    status.claude.ok    = true;
    status.claude.label = '正常';
  } else {
    status.claude.label = !apiKey ? 'キー未設定' : 'モデル未設定';
  }

  // ---- WordPress: 実際に疎通確認する ----
  try {
    const res = callWordPressApi('/wp-json/', 'get');
    if (res.statusCode === 200) {
      status.wordpress.ok    = true;
      status.wordpress.label = '正常';
    } else {
      status.wordpress.label = 'HTTP ' + res.statusCode;
    }
  } catch (e) {
    // 接続失敗はエラーにせず、状態として返す（画面表示が止まらないようにするため）
    Logger.log('getConnectionStatus(): WordPress疎通失敗 - ' + e.message);
    status.wordpress.label = '接続不可';
  }

  Logger.log('getConnectionStatus(): ' + JSON.stringify(status));
  return status;
}

// ============================================================
// T-18: 参考記事管理画面用API
// ============================================================

/**
 * 参考記事シート（シート②）を取得する。存在しない場合は分かりやすいエラーを throw する
 *
 * @returns {GoogleAppsScript.Spreadsheet.Sheet}
 * @throws {Error} シートが存在しない場合
 * @private
 */
function getReferenceSheet_() {
  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.REFERENCE);
  if (!sheet) {
    throw new Error(
      'シート「' + SHEET_NAMES.REFERENCE + '」が見つかりません。' +
      'スプレッドシートのメニュー「記事生成ツール → ①初回セットアップ実行」を実行してください。'
    );
  }
  return sheet;
}

/**
 * 参考記事シートの全データ行を返す
 * 一覧テーブル用に本文は先頭80文字だけプレビューとして返し、全文はクライアントに送らない
 * （数千〜1万文字の記事本文を毎回転送するのは無駄・可読性も悪い）
 *
 * isDefault: 先頭データ行（rowIndex === 2）は Prompt.gs::getReferenceArticleText の
 *            フォールバック元として使われるため、削除UI無効化の判定に使う
 *
 * @returns {{rows: Array<{rowIndex: number, name: string, contentPreview: string, contentLength: number, isDefault: boolean}>}}
 * @throws {Error} シートが存在しない場合
 */
function getReferenceList() {
  const sheet   = getReferenceSheet_();
  const lastRow = sheet.getLastRow();

  if (lastRow < 2) return { rows: [] }; // ヘッダーのみ = データなし

  const colName    = getColIndex(sheet, '記事名');
  const colContent = getColIndex(sheet, '記事本文');

  const values = sheet
    .getRange(2, 1, lastRow - 1, sheet.getLastColumn())
    .getValues();

  const PREVIEW_LEN = 80; // 一覧のプレビュー文字数（可読性のためサーバー側で切る）

  const rows = values.map(function (row, i) {
    const rowIndex = i + 2; // 2行目始まりの実際の行番号
    const name     = String(row[colName    - 1] || '').trim();
    const content  = String(row[colContent - 1] || '');

    return {
      rowIndex:       rowIndex,
      name:           name,
      contentPreview: content.length > PREVIEW_LEN
                        ? content.substring(0, PREVIEW_LEN) + '…'
                        : content,
      contentLength:  content.length,
      // rowIndex === 2 は先頭データ行 = デフォルト参考記事 = 削除不可
      isDefault:      rowIndex === 2,
    };
  });

  Logger.log('getReferenceList(): ' + rows.length + '件を返します。');
  return { rows: rows };
}

/**
 * 参考記事シートに1行追加する（末尾追記）
 *
 * 【重複チェック】
 * 記事名の重複は禁止する。Prompt.gs::getReferenceArticleText() が
 * 記事名で検索する仕様のため、同名があると「どちらが選ばれるか不定」になる。
 * キーワードの重複禁止を差し戻した T-15修正 とは事情が異なる
 * （キーワードは組み合わせで別記事になるが、参考記事名は識別子そのもの）
 *
 * @param {{name: string, content: string}} params
 * @returns {{rowIndex: number, name: string}}
 * @throws {Error} 名前/本文が未入力、または同名が既存の場合
 */
function addReference(params) {
  const input   = params || {};
  const name    = String(input.name    || '').trim();
  const content = String(input.content || '');

  // 必須チェック（画面側でも検証しているが、JSは改変可能なため
  // サーバー側の検証を最終防衛線とする）
  if (!name)           throw new Error('記事名を入力してください。');
  if (!content.trim()) throw new Error('記事本文を入力してください。');

  const sheet      = getReferenceSheet_();
  const colName    = getColIndex(sheet, '記事名');
  const colContent = getColIndex(sheet, '記事本文');

  // 記事名の重複チェック（識別子としての一意性を担保）
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const existingNames = sheet
      .getRange(2, colName, lastRow - 1, 1)
      .getValues()
      .map(function (r) { return String(r[0] || '').trim(); });
    if (existingNames.indexOf(name) !== -1) {
      throw new Error('同名の参考記事「' + name + '」が既に登録されています。');
    }
  }

  // 追記位置は最終行の次
  const newRowIndex = lastRow + 1;
  const totalCols   = sheet.getLastColumn();
  const rowValues   = new Array(totalCols).fill('');
  rowValues[colName    - 1] = name;
  rowValues[colContent - 1] = content;

  sheet.getRange(newRowIndex, 1, 1, totalCols).setValues([rowValues]);
  SpreadsheetApp.flush();

  Logger.log('addReference(): 行' + newRowIndex + ' に「' + name + '」を追加しました。');
  return { rowIndex: newRowIndex, name: name };
}

/**
 * 参考記事シートの1行を削除する
 *
 * 【削除の安全設計】
 *   ① デフォルト行（rowIndex === 2）は削除禁止
 *      Prompt.gs::getReferenceArticleText() のフォールバック元。
 *      削除するとフォールバックが空になり、参考記事名の指定がないキーワードで
 *      記事生成が壊れる。UI側でもボタンを disabled にしているが多層防御でここでも拒否する。
 *   ② キーワード管理シートD列（参考記事名）で参照されている行を削除しても許可する
 *      指定名が見つからない場合、Prompt.gs は自動でデフォルトへフォールバックするため
 *      実害はない（AC「削除できる」を素直に満たす・案B採用）
 *
 * @param {number} rowIndex  削除対象行（2以上）
 * @returns {{deletedRowIndex: number, name: string}}
 * @throws {Error} 引数不正、デフォルト行削除試行、行が存在しない場合
 */
function deleteReference(rowIndex) {
  const target = Number(rowIndex);

  if (!target || target < 2) {
    throw new Error('行番号が不正です（2以上の整数を指定してください）。');
  }

  // ① デフォルト行禁止（UI無効化と合わせた多層防御）
  if (target === 2) {
    throw new Error(
      'デフォルトの参考記事は削除できません（生成時のフォールバックに使用されるため）。'
    );
  }

  const sheet = getReferenceSheet_();

  // 存在しない行番号の削除リクエストは早期エラー
  if (target > sheet.getLastRow()) {
    throw new Error(
      '指定された行（' + target + '）は存在しません。画面を更新してから再試行してください。'
    );
  }

  // 削除前に名前を取得（ログとレスポンス用）
  const colName = getColIndex(sheet, '記事名');
  const name    = String(sheet.getRange(target, colName).getValue() || '').trim();

  sheet.deleteRow(target);
  SpreadsheetApp.flush();

  Logger.log('deleteReference(): 行' + target + '「' + name + '」を削除しました。');
  return { deletedRowIndex: target, name: name };
}

// ============================================================
// T-19: テンプレート管理画面用API
// ============================================================

/**
 * 構成テンプレートシート（シート③）を取得する。存在しない場合は分かりやすいエラーを throw する
 *
 * @returns {GoogleAppsScript.Spreadsheet.Sheet}
 * @throws {Error} シートが存在しない場合
 * @private
 */
function getTemplateSheet_() {
  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.TEMPLATES);
  if (!sheet) {
    throw new Error(
      'シート「' + SHEET_NAMES.TEMPLATES + '」が見つかりません。' +
      'スプレッドシートのメニュー「記事生成ツール → ①初回セットアップ実行」を実行してください。'
    );
  }
  return sheet;
}

/**
 * 構成テンプレートシートの全データ行を返す
 * 構成定義は短いカンマ区切りテキスト前提のため、プレビュー切り詰めなしで全文を返す
 * （表示側でCSSの text-overflow: ellipsis に任せる）
 *
 * isDefault: 先頭データ行（rowIndex === 2）は Prompt.gs::getTemplateDefinition の
 *            フォールバック元として使われるため、削除UI無効化の判定に使う
 *
 * @returns {{rows: Array<{rowIndex: number, name: string, definition: string, isDefault: boolean}>}}
 * @throws {Error} シートが存在しない場合
 */
function getTemplateList() {
  const sheet   = getTemplateSheet_();
  const lastRow = sheet.getLastRow();

  if (lastRow < 2) return { rows: [] }; // ヘッダーのみ = データなし

  const colName       = getColIndex(sheet, 'テンプレート名');
  const colDefinition = getColIndex(sheet, '構成定義');

  const values = sheet
    .getRange(2, 1, lastRow - 1, sheet.getLastColumn())
    .getValues();

  const rows = values.map(function (row, i) {
    const rowIndex   = i + 2;
    const name       = String(row[colName       - 1] || '').trim();
    const definition = String(row[colDefinition - 1] || '');

    return {
      rowIndex:   rowIndex,
      name:       name,
      definition: definition,
      // rowIndex === 2 は先頭データ行 = デフォルトテンプレート = 削除不可
      isDefault:  rowIndex === 2,
    };
  });

  Logger.log('getTemplateList(): ' + rows.length + '件を返します。');
  return { rows: rows };
}

/**
 * 構成テンプレートシートに1行追加する（末尾追記）
 *
 * 【重複チェック】
 * テンプレート名の重複は禁止する。Prompt.gs::getTemplateDefinition() が
 * テンプレート名で検索する仕様のため、同名があると「どちらが選ばれるか不定」になる
 *
 * @param {{name: string, definition: string}} params
 * @returns {{rowIndex: number, name: string}}
 * @throws {Error} 名前/定義が未入力、または同名が既存の場合
 */
function addTemplate(params) {
  const input      = params || {};
  const name       = String(input.name       || '').trim();
  const definition = String(input.definition || '');

  // 必須チェック（画面側でも検証しているが、JSは改変可能なため
  // サーバー側の検証を最終防衛線とする）
  if (!name)              throw new Error('テンプレート名を入力してください。');
  if (!definition.trim()) throw new Error('構成定義を入力してください。');

  const sheet         = getTemplateSheet_();
  const colName       = getColIndex(sheet, 'テンプレート名');
  const colDefinition = getColIndex(sheet, '構成定義');

  // テンプレート名の重複チェック（識別子としての一意性を担保）
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const existingNames = sheet
      .getRange(2, colName, lastRow - 1, 1)
      .getValues()
      .map(function (r) { return String(r[0] || '').trim(); });
    if (existingNames.indexOf(name) !== -1) {
      throw new Error('同名のテンプレート「' + name + '」が既に登録されています。');
    }
  }

  // 追記位置は最終行の次
  const newRowIndex = lastRow + 1;
  const totalCols   = sheet.getLastColumn();
  const rowValues   = new Array(totalCols).fill('');
  rowValues[colName       - 1] = name;
  rowValues[colDefinition - 1] = definition;

  sheet.getRange(newRowIndex, 1, 1, totalCols).setValues([rowValues]);
  SpreadsheetApp.flush();

  Logger.log('addTemplate(): 行' + newRowIndex + ' に「' + name + '」を追加しました。');
  return { rowIndex: newRowIndex, name: name };
}

/**
 * 構成テンプレートシートの1行を削除する
 *
 * 【削除の安全設計】（T-18 addReference と同じ思想）
 *   ① デフォルト行（rowIndex === 2）は削除禁止（多層防御・UI側でも disabled）
 *   ② キーワード管理シートE列で参照されている行を削除しても許可する
 *      指定名が見つからない場合、Prompt.gs::getTemplateDefinition は自動で
 *      デフォルトへフォールバックするため実害はない（案B採用）
 *
 * @param {number} rowIndex  削除対象行（2以上）
 * @returns {{deletedRowIndex: number, name: string}}
 * @throws {Error} 引数不正、デフォルト行削除試行、行が存在しない場合
 */
function deleteTemplate(rowIndex) {
  const target = Number(rowIndex);

  if (!target || target < 2) {
    throw new Error('行番号が不正です（2以上の整数を指定してください）。');
  }

  // ① デフォルト行禁止（UI無効化と合わせた多層防御）
  if (target === 2) {
    throw new Error(
      'デフォルトのテンプレートは削除できません（生成時のフォールバックに使用されるため）。'
    );
  }

  const sheet = getTemplateSheet_();

  if (target > sheet.getLastRow()) {
    throw new Error(
      '指定された行（' + target + '）は存在しません。画面を更新してから再試行してください。'
    );
  }

  const colName = getColIndex(sheet, 'テンプレート名');
  const name    = String(sheet.getRange(target, colName).getValue() || '').trim();

  sheet.deleteRow(target);
  SpreadsheetApp.flush();

  Logger.log('deleteTemplate(): 行' + target + '「' + name + '」を削除しました。');
  return { deletedRowIndex: target, name: name };
}

// ============================================================
// T-20: キーワード行ごとの参考記事・テンプレート選択機能
// ============================================================

/**
 * キーワード管理シートのD列（参考記事名）・E列（構成テンプレート名）を
 * 指定行に対して更新する。空文字を渡すとセルを空にする（デフォルトフォールバック動作）
 *
 * ドロップダウンの onchange から呼ばれる想定。既存 addKeyword() は改変しない
 * （新規追加時はD/E列を空初期化する既存挙動を維持）
 *
 * 【安全設計】
 *   - rowIndex <= 1: ヘッダー行への書き込みを防ぐため throw
 *   - rowIndex > lastRow: 存在しない行への書き込みを防ぐため throw
 *   - 値は文字列に正規化 + trim。空文字を許容（フォールバック動作を意図した空選択に対応）
 *   - 参考記事名・テンプレート名が実在するかのチェックはしない
 *     Prompt.gs は存在しない名前を渡されたら自動でデフォルトへフォールバックするため、
 *     ここで拒否すると「T-18/T-19 で削除された記事名がキーワード側に残っているケース」で
 *     ドロップダウン変更ができなくなる（実運用の複雑度を上げる）
 *
 *   ※ 更新日時は更新しない。ドロップダウン変更で「生成日時」が変わると
 *     生成履歴の並び順が混乱するため、記事生成時のみ更新する既存挙動を維持
 *
 * @param {number} rowIndex        更新対象行（2以上）
 * @param {string} referenceName   参考記事名（空文字なら空セルにする）
 * @param {string} templateName    構成テンプレート名（空文字なら空セルにする）
 * @returns {{rowIndex: number, referenceName: string, templateName: string}}
 * @throws {Error} 引数不正、ヘッダー行への更新試行、存在しない行への更新試行
 */
function updateKeywordReferences(rowIndex, referenceName, templateName) {
  const target  = Number(rowIndex);
  const refName = String(referenceName || '').trim();
  const tplName = String(templateName  || '').trim();

  if (!target || target <= 1) {
    throw new Error('行番号が不正です（2以上の整数を指定してください）。');
  }

  const sheet = getKeywordSheet_();

  if (target > sheet.getLastRow()) {
    throw new Error(
      '指定された行（' + target + '）は存在しません。画面を更新してから再試行してください。'
    );
  }

  // 列位置は必ず getColIndex 経由で取得（列位置ハードコード禁止）
  const colReference = getColIndex(sheet, '参考記事名');
  const colTemplate  = getColIndex(sheet, '構成テンプレート名');

  // D と E は連続する2列だが、将来の列順変更に強くするため個別に setValue する
  sheet.getRange(target, colReference).setValue(refName);
  sheet.getRange(target, colTemplate).setValue(tplName);
  SpreadsheetApp.flush();

  Logger.log(
    'updateKeywordReferences(): 行' + target +
    ' → 参考記事「' + (refName || '(未選択)') + '」・' +
    'テンプレート「' + (tplName || '(未選択)') + '」に更新しました。'
  );

  return { rowIndex: target, referenceName: refName, templateName: tplName };
}

// ============================================================
// T-31: 設定画面用API
// ============================================================

/**
 * 設定画面に表示するスクリプトプロパティ情報を返す
 *
 * セキュリティ方針:
 *   - CLAUDE_API_KEY / WP_API_KEY は生の値を絶対にクライアントへ返さない
 *   - 先頭n文字 + '...' + 末尾n文字 のマスク形式で返す
 *   - 未設定の場合は '' を返す（クライアント側で「未設定」と表示する）
 *
 * @returns {{claudeApiKeyMasked: string, claudeModel: string, wpBaseUrl: string, wpApiKeyMasked: string}}
 */
function getSettings() {
  const props = PropertiesService.getScriptProperties();

  /**
   * 文字列の中間をマスクする
   * headLen文字 + '...' + tailLen文字 の形式にする
   * 値が短い場合（headLen + tailLen以下）はそのまま返す
   *
   * @param {string} val      マスク対象の文字列
   * @param {number} headLen  先頭から見せる文字数
   * @param {number} tailLen  末尾から見せる文字数
   * @returns {string} マスク済み文字列（未設定なら ''）
   */
  const mask = function (val, headLen, tailLen) {
    if (!val) return '';
    // QA③🟢: 短い値をそのまま返すと、設定を打ち間違えて短い値を入れた場合に
    //   キーが画面へ全表示されてしまう。短い値は全マスクする。
    //   空文字を返してはいけない（クライアントは空文字を「未設定」と表示するため、
    //   設定済みなのに未設定と誤表示される）
    if (val.length <= headLen + tailLen) return '****';
    return val.substring(0, headLen) + '...' + val.substring(val.length - tailLen);
  };

  const settings = {
    // APIキーは先頭7文字 + '...' + 末尾4文字（例: sk-ant-...abc1）
    claudeApiKeyMasked: mask(props.getProperty('CLAUDE_API_KEY') || '', 7, 4),
    // モデル名はマスク不要（機密情報ではなく、プルダウン選択に使う）
    claudeModel:        props.getProperty('CLAUDE_MODEL')        || '',
    // WP URLはマスク不要（URLなので秘匿性が低い）
    wpBaseUrl:          props.getProperty('WP_BASE_URL')         || '',
    // WP APIキーは先頭4文字 + '...' + 末尾4文字
    wpApiKeyMasked:     mask(props.getProperty('WP_API_KEY') || '', 4, 4),
  };

  Logger.log('getSettings(): 設定情報を取得しました（APIキーはマスク済み）。');
  return settings;
}

/**
 * CLAUDE_MODEL スクリプトプロパティのみを更新する
 *
 * セキュリティ方針:
 *   - 許可リスト（ALLOWED）に含まれないモデル名は一切受け付けない
 *   - 他のプロパティ（APIキー・WP URL等）は絶対に更新しない
 *   - ホワイトリスト外の値を渡すことで任意のプロパティを書き換える攻撃を防ぐ
 *
 * 🟡-01 修正（QA②）: typeof チェックと trim() を追加
 *   - typeof チェック: 文字列以外（null・数値・undefined 等）が渡された場合に
 *     意図しないマッチを防ぐ（例: ALLOWED.indexOf(null) の誤通過を防ぐ）
 *   - trim(): 前後の空白付きモデル名（例: ' claude-haiku-4-5 '）が
 *     そのままプロパティに保存されるのを防ぐ
 *
 * @param {string} newModel  設定するモデル名（'claude-haiku-4-5' または 'claude-sonnet-4-6'）
 * @returns {{status: string, model: string}}
 * @throws {Error} 許可されていないモデル名が指定された場合
 */
function updateClaudeModel(newModel) {
  // 許可するモデル名の一覧（ここに含まれない値はすべて拒否する）
  const ALLOWED = ['claude-haiku-4-5', 'claude-sonnet-4-6'];

  // 🟡-01: typeof チェック + trim() で入力を正規化する
  const trimmedModel = (typeof newModel === 'string') ? newModel.trim() : '';

  if (ALLOWED.indexOf(trimmedModel) === -1) {
    throw new Error('許可されていないモデル名です: ' + newModel);
  }

  PropertiesService.getScriptProperties().setProperty('CLAUDE_MODEL', trimmedModel);

  Logger.log('updateClaudeModel(): CLAUDE_MODEL を「' + trimmedModel + '」に更新しました。');
  return { status: 'success', model: trimmedModel };
}

// ============================================================
// HTML インクルードヘルパー（Frontend 担当が使用）
// ============================================================

/**
 * HTML テンプレートから別の HTML ファイルをインクルードする
 * index.html で <?!= include('stylesheet') ?> のように使用する
 *
 * @param {string} filename  インクルードするファイル名（拡張子なし）
 * @returns {string} ファイルの内容文字列
 */
function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}
