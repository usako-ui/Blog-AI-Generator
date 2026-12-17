/**
 * Setup.gs
 * 役割: 初回セットアップ処理とシート構造の差分同期処理を提供する
 *       4シート（キーワード管理・参考記事・構成テンプレート・実行ログ）を冪等に自動生成し、
 *       ヘッダー行と初期サンプルデータを投入する
 *       ※「実行ログ」は初期データなし（記事生成のたびに Code.gs の logExecution_ が追記する）
 *       また、既存シートのヘッダーを最新仕様に差分適用する syncSheetStructure() を提供する
 *
 * 実装済み（Phase 2）:
 *   - setupSheets()         : メインのセットアップ処理（T-03）
 *   - setupKeywords_()      : シート①「キーワード管理」の生成と初期データ投入（内部関数）
 *   - setupReference_()     : シート②「参考記事」の生成と初期データ投入（内部関数）
 *   - setupTemplates_()     : シート③「構成テンプレート」の生成と初期データ投入（内部関数）
 *   - getOrCreateSheet_()   : シートを取得または新規作成する共通ヘルパー（内部関数）
 *
 * 実装済み（T-24）:
 *   - syncSheetStructure()  : シート構造を最新版に差分同期するメニュー公開関数
 *   - syncOneSheet_()       : 1シートのヘッダー差分適用ロジック（内部関数）
 *
 * 更新（QA修正）:
 *   - 🟡-01: setupSheets() 完了トーストに「（既存シートはスキップ）」を追記
 *   - 🟡-02: syncSheetStructure() に全シート未存在時の専用エラートーストを追加
 *   - 🟡-05: syncOneSheet_() の空シート分岐で wasEmpty フラグを返す
 *             syncSheetStructure() 側で emptyCount を集計してメッセージを分岐
 */

// ============================================================
// 期待ヘッダー定数（EXPECTED_HEADERS）
// setupKeywords_ / setupReference_ / setupTemplates_ / syncOneSheet_ が共通参照する
// ============================================================

/**
 * ステータス列にプルダウンを設定する行数（2行目から数えた行数）
 *
 * 行を追加したときも規則を引き継げるよう、余裕を持たせた固定行数を指定する。
 * 週3〜5本の運用想定に対して十分な行数であり、
 * 「列全体」に設定するより表示・処理が軽い。
 */
const STATUS_VALIDATION_ROWS = 1000;

/**
 * 各シートの期待するヘッダー列名配列
 * 列追加・列名変更時はここだけを修正する（DRY原則）
 */
const EXPECTED_HEADERS = {
  [SHEET_NAMES.KEYWORDS]: [
    'キーワード',
    'サブキーワード',
    '検索意図',
    '参考記事名',
    '構成テンプレート名',
    'ステータス',
    'タイトル',
    'WordPress URL',
    'メタディスクリプション',
    // T-13: Webアプリの生成履歴テーブルに「更新日時」を表示するため追加
    // 既存シートへはメニュー②「シート構造を最新に更新」で追加される
    '更新日時',
  ],
  [SHEET_NAMES.REFERENCE]: ['記事名', '記事本文'],
  [SHEET_NAMES.TEMPLATES]: ['テンプレート名', '構成定義'],
  // ※ ステータス列（F列）のプルダウン選択肢は STATUS_CHOICES / applyStatusValidation_ を参照
  // 実行ログ: 記事生成1回ごとの結果を追記する（トラブル調査用・Code.gs の logExecution_ が書き込む）
  //   「Web検索回数」「出典件数」を持たせているのは、
  //   出典が出ないときに「検索が呼ばれていない（＝モデルの問題）」のか
  //   「検索したが引用に至らなかった」のかをシート上で切り分けられるようにするため
  [SHEET_NAMES.LOGS]: [
    '日時',
    '行番号',
    'キーワード',
    '結果',
    'メッセージ',
    'モデル',
    'Web検索回数',
    '出典件数',
    '所要秒数',
  ],
};

// ============================================================
// T-03: メインセットアップ関数
// ============================================================

/**
 * 4シートを冪等に自動生成するメインセットアップ関数
 * 既存シートはスキップし、新規シートのみ作成してデータを投入する
 * カスタムメニュー「初回セットアップ実行」と GASエディタから直接実行できる
 *
 * 冪等なので、既存環境で再実行すると「実行ログ」シートだけが追加され、
 * 既存3シートとそのデータには一切触れない（後から追加した機能の反映手段として使える）
 */
function setupSheets() {
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    Logger.log('セットアップを開始します: ' + ss.getName());

    setupKeywords_(ss);
    setupReference_(ss);
    setupTemplates_(ss);
    // 実行ログシート。既存環境ではこのメニューを再実行すると
    // 未作成のこのシートだけが追加される（getOrCreateSheet_ が冪等なため既存3シートは無変更）
    setupLogs_(ss);

    Logger.log('セットアップが完了しました。');
    // 🟡-01 修正: 既存シートがすべてスキップされた場合も「完了しました」と表示されていたため
    //             「（既存シートはスキップ）」を追記してユーザーの誤解を防ぐ
    SpreadsheetApp.getActiveSpreadsheet().toast(
      '4シートのセットアップが完了しました（既存シートはスキップ）。',
      'セットアップ完了',
      5
    );
  } catch (e) {
    Logger.log('setupSheets() でエラーが発生しました: ' + e.stack);
    SpreadsheetApp.getUi().alert(
      'セットアップ中にエラーが発生しました。\n\n' + e.message
    );
  }
}

// ============================================================
// T-24: シート構造差分同期関数
// ============================================================

/**
 * シート構造を最新版に差分同期するメニュー公開関数
 * 列名変更・新列追加のみを実行し、既存データと既存列は変更しない
 * カスタムメニュー「シート構造を最新に更新」から呼び出される
 *
 * 🟡-02 修正: 全シート未存在時（setupSheets 実行前）に「✅ すでに最新です」と
 *             誤情報が出ていた問題を修正。skippedCount で検出して専用トーストを表示。
 * 🟡-05 修正: syncOneSheet_() が wasEmpty フラグを返すようになったため、
 *             emptyCount を集計してトーストメッセージを分岐する。
 */
function syncSheetStructure() {
  try {
    const ui = SpreadsheetApp.getUi();

    // ユーザーへ確認ダイアログを表示
    const response = ui.alert(
      'シート構造の更新確認',
      'シート構造を最新版に更新します。\n列名変更・新列追加のみ実行します。\n既存データとあなたが追加した列は変更されません。\n実行しますか？',
      ui.ButtonSet.YES_NO
    );

    // NO を選択した場合はキャンセルして終了
    if (response !== ui.Button.YES) {
      Logger.log('ユーザーがキャンセルしました。');
      return;
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let totalRenamed  = 0;
    let totalInserted = 0;
    // 🟡-02 修正: シートが存在しないためスキップした件数
    let skippedCount  = 0;
    // 🟡-05 修正: ヘッダーを投入したが wasEmpty フラグが立ったシートの件数
    let emptyCount    = 0;

    // 3シート各々に差分適用を実行する
    const sheetTargets = [
      { name: SHEET_NAMES.KEYWORDS,  headers: EXPECTED_HEADERS[SHEET_NAMES.KEYWORDS] },
      { name: SHEET_NAMES.REFERENCE, headers: EXPECTED_HEADERS[SHEET_NAMES.REFERENCE] },
      { name: SHEET_NAMES.TEMPLATES, headers: EXPECTED_HEADERS[SHEET_NAMES.TEMPLATES] },
    ];

    for (const target of sheetTargets) {
      const sheet = ss.getSheetByName(target.name);

      // シートが存在しない場合はスキップ（この機能は「既存シートの差分適用」専用）
      if (!sheet) {
        Logger.log(
          'シート「' + target.name + '」が存在しないためスキップします。' +
          '先に「初回セットアップ実行」を実行してください。'
        );
        // 🟡-02 修正: スキップ件数をカウントして全スキップを検出できるようにする
        skippedCount++;
        continue;
      }

      const result = syncOneSheet_(sheet, target.headers);
      totalRenamed  += result.renamed;
      totalInserted += result.inserted;

      // 「キーワード管理」シートは、ヘッダー同期のあとにF列のプルダウンを設定し直す
      // （既に運用中のシートへプルダウンを後追いで反映するための経路。
      //   列順が変わっている場合もヘッダー名で列を特定するため正しい列に付く）
      if (target.name === SHEET_NAMES.KEYWORDS) {
        applyStatusValidation_(sheet);
      }
      // 🟡-05 修正: 空シートだった場合は emptyCount に加算する
      if (result.wasEmpty) {
        emptyCount++;
      }
    }

    // 🟡-02 修正: 全シートがスキップ（未作成）だった場合は専用のエラートーストを表示する
    //             この分岐を追加しないと totalChanges=0 → 「✅ すでに最新です」と誤表示される
    if (skippedCount === 3) {
      ss.toast(
        '⚠️ 3シートすべて未作成です。先に「①初回セットアップ実行」を実行してください。',
        'シート構造 更新',
        8
      );
      return;
    }

    // 変更件数に応じてトーストメッセージを切り替える
    const totalChanges = totalRenamed + totalInserted;

    // 🟡-05 修正: 空シートがあった場合のメッセージ分岐
    //   emptyCount > 0 かつ totalChanges === 0 → 空シートのヘッダーのみ投入した旨を案内
    //   emptyCount > 0 かつ totalChanges > 0   → 通常の変更完了メッセージに空シート件数を付記
    //   emptyCount === 0 かつ totalChanges === 0 → 既存の「✅ すでに最新です」
    //   emptyCount === 0 かつ totalChanges > 0   → 既存の変更完了メッセージ
    if (emptyCount > 0 && totalChanges === 0) {
      ss.toast(
        '⚠️ ' + emptyCount + '個のシートが空でした。ヘッダーだけ投入しましたが、' +
        '初期データは「①初回セットアップ実行」で投入してください。',
        'シート構造 更新',
        8
      );
    } else if (emptyCount > 0 && totalChanges > 0) {
      ss.toast(
        '✅ 更新完了｜列名変更：' + totalRenamed + '件 / 新列追加：' + totalInserted + '件' +
        '（空シート：' + emptyCount + '件 ヘッダーのみ投入）',
        'シート構造 更新',
        5
      );
    } else if (totalChanges === 0) {
      ss.toast(
        '✅ すでに最新です。変更はありませんでした。',
        'シート構造 更新',
        5
      );
    } else {
      ss.toast(
        '✅ 更新完了｜列名変更：' + totalRenamed + '件 / 新列追加：' + totalInserted + '件',
        'シート構造 更新',
        5
      );
    }

  } catch (e) {
    Logger.log('syncSheetStructure() でエラーが発生しました: ' + e.stack);
    SpreadsheetApp.getUi().alert(
      '更新中にエラーが発生しました。\n\n' + e.message
    );
  }
}

/**
 * 1シートのヘッダー差分適用ロジック
 * 期待ヘッダーと現在のヘッダーを比較し、列名変更・新列挿入を行う
 * 削除・順序変更は安全のため行わない
 *
 * アルゴリズム概要:
 *   expectedHeaders を先頭から順に走査し、各列名を実ヘッダー配列で indexOf 検索する。
 *   - 見つかった（indexOf >= 0）: 正しい列名が存在 → 触らない
 *   - 見つからない（indexOf === -1）:
 *       同じ位置 i の実ヘッダーが expectedHeaders 全体にも存在しない
 *       → 「同位置の名前変更」とみなし実ヘッダー[i] を新列名で上書き（renamed++）
 *     それ以外（新列）:
 *       → i+1 列目の直前に insertColumnBefore で列を挿入し、ヘッダー書き込み（inserted++）
 *       → 実ヘッダー配列を splice で更新して以降のインデックスを維持
 *
 * 🟡-05 修正: 空シート分岐でヘッダーは投入するが inserted カウントは 0 のまま維持し、
 *             代わりに wasEmpty: true を返して呼び出し元でトーストを分岐できるようにする。
 *             （空シートへの初期データ投入は setupSheets の役割であり、
 *               「新列追加 N件」と表示するのは誤情報になるため）
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet  対象シート
 * @param {string[]} expectedHeaders  期待するヘッダー名配列
 * @returns {{ renamed: number, inserted: number, wasEmpty: boolean }}  変更件数と空シートフラグ
 */
function syncOneSheet_(sheet, expectedHeaders) {
  let renamed  = 0;
  let inserted = 0;
  const sheetName = sheet.getName();

  // 現在のヘッダー行の列数を取得
  const lastCol = sheet.getLastColumn();

  // 🟡-05 修正: 空シートの場合はヘッダーのみ投入して終了
  //             inserted は 0 のまま wasEmpty: true を返す
  //             （「新列追加 N件」という誤情報を防ぐため）
  if (lastCol === 0) {
    sheet.getRange(1, 1, 1, expectedHeaders.length).setValues([expectedHeaders]);
    Logger.log(
      'シート「' + sheetName + '」が空のためヘッダーのみ投入しました（初期データは setupSheets を再実行してください）。'
    );
    return { renamed: 0, inserted: 0, wasEmpty: true };
  }

  // ヘッダー行を配列として取得（後続処理で splice により更新していく）
  // map(String) で数値セルの型ズレを防ぐ
  let currentHeaders = sheet
    .getRange(1, 1, 1, lastCol)
    .getValues()[0]
    .map(String);

  // expectedHeaders を先頭から順に走査して差分を適用する
  for (let i = 0; i < expectedHeaders.length; i++) {
    const expectedName = expectedHeaders[i];
    const foundIndex   = currentHeaders.indexOf(expectedName);

    if (foundIndex >= 0) {
      // 期待する列名がすでに存在する → 何もしない
      // （位置が異なる場合の順序変更は今回スコープ外）
      continue;
    }

    // 期待する列名が実ヘッダーに存在しない → 名前変更 or 新規挿入 を判定する
    // 同じ位置 i の現在の列名を取得（実ヘッダーが短い場合は undefined）
    const currentNameAtSamePos = currentHeaders[i];

    // 「同位置の名前変更」の条件:
    //   1. 同じ位置に列が存在する（currentNameAtSamePos が undefined でない）
    //   2. その列名が期待リスト全体に含まれない（孤立した旧列名）
    const isCurrentNameOrphan =
      currentNameAtSamePos !== undefined &&
      currentNameAtSamePos !== '' &&
      expectedHeaders.indexOf(currentNameAtSamePos) === -1;

    if (currentNameAtSamePos !== undefined && isCurrentNameOrphan) {
      // 「同位置の名前変更」: 実ヘッダー[i] を expectedHeaders[i] で上書きする
      sheet.getRange(1, i + 1).setValue(expectedName);
      Logger.log(
        'シート「' + sheetName + '」: ' +
        currentNameAtSamePos + ' → ' + expectedName + ' (rename)'
      );
      // 配列も更新して以降の判定に反映する
      currentHeaders[i] = expectedName;
      renamed++;
    } else {
      // 新列挿入: 期待位置 i+1 の直前に列を挿入してヘッダーを書き込む
      // GAS の insertColumnBefore は 1始まりインデックスを受け取る
      sheet.insertColumnBefore(i + 1);
      sheet.getRange(1, i + 1).setValue(expectedName);
      Logger.log(
        'シート「' + sheetName + '」: 「' + expectedName + '」を ' + (i + 1) + ' 列目に挿入しました'
      );
      // 実ヘッダー配列に挿入してインデックスを同期させる（以降の走査がズレないようにする）
      currentHeaders.splice(i, 0, expectedName);
      inserted++;
    }
  }

  return { renamed, inserted, wasEmpty: false };
}

// ============================================================
// 内部ヘルパー関数
// ============================================================

/**
 * 指定名のシートを取得する。存在しない場合は新規作成して返す
 * 既存シートは触らず返すことで冪等性を保つ
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss  スプレッドシートオブジェクト
 * @param {string} sheetName  シート名
 * @returns {{ sheet: GoogleAppsScript.Spreadsheet.Sheet, isNew: boolean }}
 *          sheet: シートオブジェクト、isNew: 新規作成した場合 true
 */
function getOrCreateSheet_(ss, sheetName) {
  let sheet = ss.getSheetByName(sheetName);
  if (sheet) {
    Logger.log('シート「' + sheetName + '」は既に存在するためスキップします。');
    return { sheet: sheet, isNew: false };
  }
  sheet = ss.insertSheet(sheetName);
  Logger.log('シート「' + sheetName + '」を新規作成しました。');
  return { sheet: sheet, isNew: true };
}

// ============================================================
// シート①「キーワード管理」
// ============================================================

/**
 * シート①「キーワード管理」を作成し、ヘッダーと初期キーワードデータを投入する
 * CSV の列構成（キーワード/サブキーワード/ステータス/タイトル/WP URL）を
 * 要件の列構成（A〜I）にマッピングして投入する
 *
 * CSVマッピング仕様（元の仕様の5列名を基準に、追加列を挟み込む構成）:
 *   csv「キーワード」     → A列「キーワード」
 *   csv「サブキーワード」 → B列「サブキーワード」
 *   C列「検索意図」       → 空欄（手動入力）
 *   D列「参考記事名」     → 空欄（デフォルト参考記事にフォールバック）
 *   E列「構成テンプレート名」→ 空欄（デフォルトテンプレートにフォールバック）
 *   csv「ステータス」「未生成」→ F列「ステータス」「未処理」に正規化して投入
 *   G列「タイトル」       → 空欄（Phase 3で Claude応答の1行目 # タイトルから抽出）
 *   H列「WordPress URL」  → 空欄（Phase 3で WP下書き投稿後にURL記録）
 *   I列「メタディスクリプション」→ 空欄（v1.0で自動投入）
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 */
function setupKeywords_(ss) {
  const { sheet, isNew } = getOrCreateSheet_(ss, SHEET_NAMES.KEYWORDS);
  if (!isNew) return;

  // EXPECTED_HEADERS 定数からヘッダーを取得（リテラル重複排除）
  const headers = EXPECTED_HEADERS[SHEET_NAMES.KEYWORDS];
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);

  // ヘッダー行を装飾（視認性向上）
  sheet
    .getRange(1, 1, 1, headers.length)
    .setBackground('#1a2744')
    .setFontColor('#ffffff')
    .setFontWeight('bold');

  // 初期キーワードデータ（keywords.csv から手動マッピング済み）
  // ステータス「未生成」→「未処理」に正規化する
  // 注意: csv の「タイトル」列は Phase 3 で自動抽出するため初期は空欄。
  //       csv の「WP URL」列も投稿後に自動記録するため初期は空欄。
  const csvData = [
    // [キーワード, サブKW, 検索意図, 参考記事名, テンプレート名, ステータス, タイトル, WP URL, メタ]
    ['勤怠管理 エクセル 限界',      '集計ミス, 工数',   '', '', '', STATUS.PENDING, '', '', ''],
    ['有給休暇 管理 方法',           '5日義務, 取得率', '', '', '', STATUS.PENDING, '', '', ''],
    ['テレワーク 勤怠管理 課題',     '打刻, 中抜け',     '', '', '', STATUS.PENDING, '', '', ''],
    ['36協定 残業時間 上限',         '特別条項, 罰則',   '', '', '', STATUS.PENDING, '', '', ''],
    ['勤怠管理システム 比較 選び方', 'クラウド, 料金',   '', '', '', STATUS.PENDING, '', '', ''],
  ];

  sheet.getRange(2, 1, csvData.length, headers.length).setValues(csvData);

  // F列（ステータス）にプルダウンを設定する
  applyStatusValidation_(sheet);

  // 列幅を調整して見やすくする
  sheet.setColumnWidth(1, 220); // A: キーワード
  sheet.setColumnWidth(2, 160); // B: サブキーワード
  sheet.setColumnWidth(3, 200); // C: 検索意図
  sheet.setColumnWidth(6, 90);  // F: ステータス
  sheet.setColumnWidth(7, 240); // G: タイトル
  sheet.setColumnWidth(8, 250); // H: WordPress URL
  sheet.setColumnWidth(9, 260); // I: メタディスクリプション

  Logger.log('シート①「キーワード管理」にヘッダー（A〜I）と初期データ5行を投入しました。');
}

// ============================================================
// ステータス列（F列）のプルダウン設定
// ============================================================

/**
 * ステータス列のプルダウン選択肢
 *
 * 【なぜエラー種別まで含めるか】
 * この一覧に無い値がセルに入ると、Sheetsは「無効なデータ」として
 * 赤い三角マークを表示する。エラー種別はシステムが自動で書き込むため、
 * 一覧から漏らすとエラー行が毎回警告表示になり、担当者を不安にさせる。
 * そのため STATUS 定数（Code.gs）の全値を選択肢に含める。
 */
const STATUS_CHOICES = [
  STATUS.PENDING,
  STATUS.GENERATING,
  STATUS.DONE,
  STATUS.POSTED,
  STATUS.ERROR,
  STATUS.ERROR_API,
  STATUS.ERROR_WP,
  STATUS.ERROR_TIMEOUT,
];

/**
 * 「キーワード管理」シートのF列（ステータス）にプルダウン（入力規則）を設定する
 *
 * 【背景】
 * 記事を公開したあと、担当者が手動でステータスを「投稿済み」へ変更する運用のため、
 * 手入力ではなくプルダウンから選べる必要がある（表記ゆれ・打ち間違いの防止）。
 *
 * 【設計上の判断】
 * - 列指定ではなく 2行目〜STATUS_VALIDATION_ROWS 行目に適用する
 *   （1行目はヘッダーのため除外。行を追加してもこの範囲内なら規則を引き継ぐ）
 * - setAllowInvalid(true)：一覧に無い値でも書き込みを拒否しない。
 *   将来ステータスを追加したときに、記事生成そのものが失敗するのを防ぐための安全弁
 * - ヘッダー名から列を特定する（列順が変わっても壊れないようにするため）
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 「キーワード管理」シート
 * @returns {boolean} 設定できたら true、列が見つからず設定しなかった場合は false
 */
function applyStatusValidation_(sheet) {
  try {
    const colIndex = getColIndex(sheet, 'ステータス');

    const rule = SpreadsheetApp.newDataValidation()
      .requireValueInList(STATUS_CHOICES, true) // 第2引数 true = プルダウン矢印を表示する
      .setAllowInvalid(true)
      .setHelpText('公開が完了したら「投稿済み」を選択してください。')
      .build();

    sheet
      .getRange(2, colIndex, STATUS_VALIDATION_ROWS, 1)
      .setDataValidation(rule);

    Logger.log('ステータス列（' + colIndex + '列目）にプルダウンを設定しました。');
    return true;
  } catch (e) {
    // 入力規則の設定に失敗しても、シート作成そのものは成功させる
    // （プルダウンは運用上の利便機能であり、記事生成の動作には影響しないため）
    Logger.log('applyStatusValidation_(): プルダウンの設定に失敗しました: ' + e.message);
    return false;
  }
}

// ============================================================
// シート②「参考記事」
// ============================================================

/**
 * シート②「参考記事」を作成し、ヘッダーとデフォルト参考記事を投入する
 * B列には bolt-reference/sample-article.md の全文を1セルに埋め込む（Markdown形式のまま）
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 */
function setupReference_(ss) {
  const { sheet, isNew } = getOrCreateSheet_(ss, SHEET_NAMES.REFERENCE);
  if (!isNew) return;

  // EXPECTED_HEADERS 定数からヘッダーを取得（リテラル重複排除）
  const headers = EXPECTED_HEADERS[SHEET_NAMES.REFERENCE];
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  sheet
    .getRange(1, 1, 1, headers.length)
    .setBackground('#1a2744')
    .setFontColor('#ffffff')
    .setFontWeight('bold');

  // bolt-reference/sample-article.md の本文全体（Markdown含む・改行そのまま）
  // GAS では文字列内の改行を \n で表現できる
  const sampleArticleText =
    '# 「勤怠管理はエクセルで十分」は本当か？担当者が見落としがちな3つの落とし穴\n' +
    '\n' +
    '> 出典: クラウド勤怠管理ツール「キンタイ Cloud」公式ブログ（架空・案件2 のサンプル素材）\n' +
    '> 用途: Step 3 のプロンプト設計で「このトーンマナーで書いて」と AI に渡す見本記事\n' +
    '\n' +
    '「うちはまだ社員数もそこまで多くないし、勤怠管理はエクセルで回せている」——そう考えている労務・総務担当の方は少なくありません。確かにエクセルは手軽で、追加コストもかからない優秀なツールです。ただ、会社の成長や働き方の変化に合わせて、いつのまにか"見えないコスト"が膨らんでいることも事実です。この記事では、エクセル勤怠を続けるうえで担当者が見落としがちな3つの落とし穴を、現場目線で整理します。\n' +
    '\n' +
    '## 落とし穴①：集計ミスは「気づけないまま」積み上がる\n' +
    '\n' +
    'エクセル勤怠で最も多いトラブルが、関数のズレやコピペミスによる集計誤りです。1人分の残業時間が数分ずれるだけなら気づきにくいですが、それが数十人・十数か月分積み重なると、未払い残業として後から大きな金額で表面化することがあります。しかもエクセルは「誰がいつ何を変更したか」の履歴が残らないため、原因の特定にも時間がかかります。月末のたびに担当者が電卓で検算している——そんな状態は、すでにエクセルの限界サインかもしれません。\n' +
    '\n' +
    '## 落とし穴②：法改正への対応が、どうしても後手に回る\n' +
    '\n' +
    '働き方関連の法改正は、ここ数年だけでも「有給休暇の年5日取得義務」「36協定の残業上限規制」「割増賃金率の引き上げ」など立て続けに行われています。エクセル運用の場合、こうした改正のたびに数式やシートを自前で組み直す必要があり、対応が遅れるほど労務リスクが高まります。特に有給5日の取得状況や、残業の上限超過は「うっかり見落とした」では済まされない領域です。\n' +
    '\n' +
    '## 落とし穴③：テレワークや多様な働き方に追いつけない\n' +
    '\n' +
    'オフィス出社が前提だった頃は、タイムカードやエクセルでも十分でした。しかしテレワーク・時差出勤・中抜けといった柔軟な働き方が広がると、「いつ・どこで・どれだけ働いたか」を正確に記録すること自体が難しくなります。自己申告ベースのエクセルでは、打刻漏れや申告忘れが増え、結果として正確な労働時間の把握ができなくなる——これは、従業員にとっても会社にとっても不幸な状態です。\n' +
    '\n' +
    '## まとめ：エクセルが悪いのではなく、「フェーズ」の問題\n' +
    '\n' +
    'ここまで3つの落とし穴を挙げましたが、エクセルそのものが悪いわけではありません。大切なのは、自社の人数・働き方が「エクセルで回せるフェーズ」を超えていないかを定期的に見直すことです。まずは、月末の勤怠集計に毎月どれくらいの工数がかかっているかを可視化してみてください。その時間が「本来やるべき仕事」を圧迫しているなら、それがシステム化を検討するベストなタイミングです。';

  // 初期データ1行: デフォルト参考記事
  const initialData = [
    ['デフォルト（勤怠管理サンプル）', sampleArticleText],
  ];
  sheet.getRange(2, 1, 1, 2).setValues(initialData);

  // B列のセルは本文が長いため折り返しを「クリップ」にして見やすくする
  sheet.getRange('B:B').setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP);
  sheet.setColumnWidth(1, 240); // 記事名
  sheet.setColumnWidth(2, 400); // 記事本文（プレビュー表示用）

  Logger.log('シート②「参考記事」にヘッダーとデフォルト参考記事を投入しました。');
}

// ============================================================
// シート③「構成テンプレート」
// ============================================================

/**
 * シート③「構成テンプレート」を作成し、ヘッダーとデフォルトテンプレートを投入する
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 */
function setupTemplates_(ss) {
  const { sheet, isNew } = getOrCreateSheet_(ss, SHEET_NAMES.TEMPLATES);
  if (!isNew) return;

  // EXPECTED_HEADERS 定数からヘッダーを取得（リテラル重複排除）
  const headers = EXPECTED_HEADERS[SHEET_NAMES.TEMPLATES];
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  sheet
    .getRange(1, 1, 1, headers.length)
    .setBackground('#1a2744')
    .setFontColor('#ffffff')
    .setFontWeight('bold');

  // 初期データ1行: デフォルトテンプレート
  const initialData = [
    [
      'デフォルト',
      'タイトル, 導入（200文字程度）, H2見出し×3（各500文字程度）, まとめ（200文字程度）',
    ],
  ];
  sheet.getRange(2, 1, 1, 2).setValues(initialData);

  sheet.setColumnWidth(1, 200); // テンプレート名
  sheet.setColumnWidth(2, 500); // 構成定義

  Logger.log('シート③「構成テンプレート」にヘッダーとデフォルトテンプレートを投入しました。');
}

/**
 * シート④「実行ログ」を作成し、ヘッダーを投入する
 *
 * 初期データは投入しない（記事生成が実行されるたびに Code.gs の logExecution_ が追記する）。
 * 新しいログは常に2行目へ挿入されるため、ヘッダー行を固定表示にしておく。
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss  対象スプレッドシート
 * @private
 */
function setupLogs_(ss) {
  const { sheet, isNew } = getOrCreateSheet_(ss, SHEET_NAMES.LOGS);
  if (!isNew) return;

  const headers = EXPECTED_HEADERS[SHEET_NAMES.LOGS];
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  sheet
    .getRange(1, 1, 1, headers.length)
    .setBackground('#1a2744')
    .setFontColor('#ffffff')
    .setFontWeight('bold');

  // ヘッダー行を固定して、下へスクロールしても列名が見えるようにする
  sheet.setFrozenRows(1);

  sheet.setColumnWidth(1, 150); // 日時
  sheet.setColumnWidth(2, 70);  // 行番号
  sheet.setColumnWidth(3, 220); // キーワード
  sheet.setColumnWidth(4, 140); // 結果
  sheet.setColumnWidth(5, 500); // メッセージ（エラー詳細。最も幅を取る）
  sheet.setColumnWidth(6, 160); // モデル
  sheet.setColumnWidth(7, 100); // Web検索回数
  sheet.setColumnWidth(8, 80);  // 出典件数
  sheet.setColumnWidth(9, 90);  // 所要秒数

  Logger.log('シート④「実行ログ」にヘッダーを投入しました。');
}
