/**
 * Menu.gs
 * 役割: スプレッドシートを開いたときにカスタムメニュー「記事生成ツール」を追加する
 *       管理者（開発者）向けの操作ショートカットを提供する
 *
 * 実装済み（Phase 2）:
 *   - onOpen()                 : スプレッドシート起動時にカスタムメニューを追加する（T-04）
 *   - checkPropertiesAndShow() : スクリプトプロパティの存在確認結果を画面表示する（T-04）
 *   - showWebAppUrl()          : WebアプリのデプロイURLをダイアログで表示する（T-04）
 *
 * 更新（T-24）:
 *   - onOpen() に「②シート構造を最新に更新」を追加し、番号を繰り下げた
 *
 * 更新（QA修正）:
 *   - 🔴-01: addMenu() → createMenu().addToUi() に変更（V8推奨API）
 *   - 🟡-04: showWebAppUrl() のデプロイ手順ガイダンス「実行するユーザー」を USER_DEPLOYING に整合
 *
 * 更新（T-27 / LocalWP + ngrok 対応）:
 *   - onOpen() に「⑥WordPress接続テスト」を追加（WpTest.gs の testWordPressConnection を呼ぶ）
 *
 * 更新（QA②修正 T-34）:
 *   - 🔴-02: onOpen() に「⑦「生成中」を「未処理」に戻す（リカバリ）」を追加
 *             Code.gs の cleanupStuckRows() を呼ぶ
 */

// ============================================================
// T-04: カスタムメニュー
// ============================================================

/**
 * スプレッドシートを開いたときに自動実行されるトリガー関数
 * カスタムメニュー「記事生成ツール」に操作項目を追加する
 *
 * メニュー項目:
 *   1. 初回セットアップ実行      → setupSheets()            (Setup.gs)
 *   2. シート構造を最新に更新    → syncSheetStructure()     (Setup.gs / T-24)
 *   ─────（区切り線）─────
 *   3. 選択行を生成する          → generateSelectedRow()    (Code.gs / Phase 3)
 *   ─────（区切り線）─────
 *   4. 設定確認                  → checkPropertiesAndShow()  (Menu.gs)
 *   5. WebアプリURLを表示        → showWebAppUrl()           (Menu.gs)
 *   ─────（区切り線）─────
 *   6. WordPress接続テスト       → testWordPressConnection() (WpTest.gs / T-27)
 *   ─────（区切り線）─────
 *   7. 「生成中」を「未処理」に戻す（リカバリ） → cleanupStuckRows() (Code.gs / T-34)
 */
function onOpen() {
  // 🔴-01 修正: addMenu()（Rhinoランタイム時代の旧API）を
  //             createMenu().addToUi()（V8公式推奨API）に置き換える
  SpreadsheetApp.getUi()
    .createMenu('記事生成ツール')
    .addItem('①初回セットアップ実行',    'setupSheets')
    .addItem('②シート構造を最新に更新',  'syncSheetStructure')
    .addSeparator()
    .addItem('③選択行を生成する',        'generateSelectedRow')
    .addSeparator()
    .addItem('④設定確認',               'checkPropertiesAndShow')
    .addItem('⑤WebアプリURLを表示',     'showWebAppUrl')
    .addSeparator()
    // T-27: ngrok URLは起動のたびに変わるため、記事生成前の疎通確認用に常設する
    .addItem('⑥WordPress接続テスト',    'testWordPressConnection')
    .addSeparator()
    // T-34 🔴-02: GAS 6分制限で「生成中」のまま止まった行を手動でリカバリする
    .addItem('⑦「生成中」を「未処理」に戻す（リカバリ）', 'cleanupStuckRows')
    .addToUi();
}

/**
 * スクリプトプロパティの存在を確認し、結果をダイアログで通知する
 * 成功時: 「OK」トーストを3秒表示
 * 失敗時: 欠落キー名を含むアラートダイアログを表示
 */
function checkPropertiesAndShow() {
  try {
    checkProperties(); // WebApp.gs の検証関数を呼び出す
    // 全プロパティ存在確認 → OK トースト（3秒）
    SpreadsheetApp.getActiveSpreadsheet().toast(
      '4つのスクリプトプロパティがすべて設定されています。',
      '設定確認: OK',
      3
    );
    Logger.log('checkProperties(): 全プロパティの存在を確認しました。');
  } catch (e) {
    Logger.log('checkProperties() でエラー: ' + e.message);
    SpreadsheetApp.getUi().alert(
      '【設定確認エラー】\n\n' +
        e.message +
        '\n\nGASエディタの「プロジェクトの設定」→「スクリプトプロパティ」から登録してください。'
    );
  }
}

/**
 * デプロイ済みWebアプリのURLを取得してダイアログで表示する
 *
 * 【なぜスクリプトプロパティを優先するか】
 * ScriptApp.getService().getUrl() は「どのデプロイのURLを返すか」を指定できない。
 * デプロイを新規作成すると新しいURLが発行されるため（既存デプロイの更新ならURLは不変）、
 * 複数のデプロイが存在する環境では、実際にクライアントへ共有したURLと
 * getUrl() の戻り値が一致しないことがある。
 * そこで「共有するURL」を WEB_APP_URL に明示登録できるようにし、
 * 登録があればそれを唯一の正解として表示する。
 *
 * WEB_APP_URL は任意プロパティ（未登録でも動作する）。
 * checkProperties() の必須4プロパティには含めない。
 */
function showWebAppUrl() {
  try {
    const props = PropertiesService.getScriptProperties();

    // 管理者が明示登録した「クライアントへ共有するURL」
    const registeredUrl = String(props.getProperty('WEB_APP_URL') || '').trim();

    // ScriptApp が自動検出するURL（取得できない場合もあるため個別に try で囲む）
    let detectedUrl = '';
    try {
      detectedUrl = String(ScriptApp.getService().getUrl() || '').trim();
    } catch (e) {
      Logger.log('showWebAppUrl(): getUrl() の取得に失敗しました: ' + e.message);
    }

    const lines = [];

    if (registeredUrl) {
      // ---- 登録済み: 登録値が唯一の正解。画面には1つのURLだけを出す ----
      //
      // 自動検出値を併記していたが、「どちらが有効か」を利用者に判断させる形になり
      // 混乱を招いた。管理者が意図して登録した値が正解なので、画面は1つに絞る。
      // 比較用の自動検出値は下の Logger.log に残すため、調査時は実行ログで追える。
      lines.push('【共有用WebアプリURL】');
      lines.push('');
      lines.push(registeredUrl);
      lines.push('');
      lines.push('このURLを担当者に共有してください。');
      lines.push('');
      lines.push('─────────────────────');
      lines.push('※ デプロイを新規作成した場合は、スクリプトプロパティ');
      lines.push('   WEB_APP_URL も新しいURLに更新してください。');
      lines.push('   （既存デプロイの更新ならURLは変わりません）');

    } else if (detectedUrl) {
      // ---- 未登録: 自動検出値を出すが、確実な手順を必ず添える ----
      lines.push('【自動検出したWebアプリURL】');
      lines.push(detectedUrl);

      // /dev で終わるURLは編集権限者しか開けないため、共有すると必ず失敗する
      if (detectedUrl.slice(-4) === '/dev') {
        lines.push('');
        lines.push('⚠️ これは開発用URL（末尾 /dev）です。');
        lines.push('   編集権限を持つ人しか開けないため、クライアントには共有できません。');
        lines.push('   共有するのは末尾が /exec のURLです。');
      }

      lines.push('');
      lines.push('⚠️ このURLが最新のデプロイと一致しない場合があります。');
      lines.push('   URLの取得APIは「どのデプロイか」を指定できないため、');
      lines.push('   デプロイを作り直した環境では古いURLが返ることがあります。');
      lines.push('');
      lines.push('【確実に共有用URLを固定する手順】');
      lines.push('1. GASエディタ右上「デプロイ」→「デプロイを管理」');
      lines.push('2. 有効なデプロイの「ウェブアプリ」URL（末尾 /exec）をコピー');
      lines.push('3. 「プロジェクトの設定」→「スクリプト プロパティ」で');
      lines.push('   プロパティ名: WEB_APP_URL');
      lines.push('   値: コピーしたURL');
      lines.push('   として保存');
      lines.push('');
      lines.push('→ 次回以降、このメニューは常にそのURLを表示します。');

    } else {
      // ---- 未デプロイ ----
      lines.push('WebアプリのURLがまだ取得できません。');
      lines.push('');
      lines.push('【デプロイ手順】');
      lines.push('1. GASエディタ右上「デプロイ」→「新しいデプロイ」');
      lines.push('2. 種類: ウェブアプリ');
      // 🟡-04 修正: appsscript.json の executeAs を USER_DEPLOYING に変更したため
      //             ガイダンステキストも「自分（開発者として実行）」に整合させる
      lines.push('3. 実行するユーザー: 自分（開発者として実行）');
      lines.push('4. アクセスできるユーザー: Googleアカウントを持つ全員');
      lines.push('5. デプロイ後にこのメニューを再実行してください。');
      lines.push('');
      lines.push('※ 既にデプロイ済みの場合は、「デプロイを管理」から');
      lines.push('   ウェブアプリURL（末尾 /exec）をコピーし、');
      lines.push('   スクリプトプロパティ WEB_APP_URL に登録してください。');
    }

    Logger.log('showWebAppUrl(): 登録値=' + (registeredUrl || '(なし)') +
               ' / 自動検出値=' + (detectedUrl || '(なし)'));

    SpreadsheetApp.getUi().alert(lines.join('\n'));

  } catch (e) {
    Logger.log('showWebAppUrl() でエラー: ' + e.stack);
    SpreadsheetApp.getUi().alert(
      'WebアプリURLの取得中にエラーが発生しました。\n\n' + e.message
    );
  }
}
