/**
 * Code.gs
 * 役割: 記事生成パイプラインのオーケストレーション（制御）と共通ユーティリティ関数を提供する
 * 依存: Setup.gs（シート構造）, Prompt.gs（プロンプト組み立て）, WebApp.gs（プロパティチェック）
 *
 * 実装済み（Phase 1）:
 *   - getColIndex()    : ヘッダー名で列インデックスを動的取得する共通ユーティリティ（T-05）
 *   - formatDateTime() : 日時値を 'yyyy-MM-dd HH:mm' 形式の文字列に統一する共通ヘルパー
 *
 * 更新（QA修正）:
 *   - 🔴-02: getColIndex() に空シートガードを追加（lastCol === 0 時の GAS 内部クラッシュ防止）
 *
 * 実装済み（Phase 3）:
 *   - generateArticle()      : Claude API を呼び出して記事本文を生成する（T-07）
 *   - updateStatus()         : キーワード管理シートのステータス列を更新する（T-08）
 *   - saveToWordPress()      : WordPress REST API へ下書き保存する（T-09）
 *   - generateSelectedRow()  : カスタムメニュー「選択行を生成する」のエントリーポイント（T-10）
 *   - runPipeline()          : 1行分の記事生成パイプライン全体を制御する（T-10）
 *
 * 更新（T-27 / LocalWP + ngrok 対応）:
 *   - getWpConfig()          : WP設定の取得＋ローカル専用アドレスのガードを追加
 *   - callWordPressApi()     : WP REST API 呼び出しの共通化（ngrok警告回避・リダイレクト検出）
 *   - buildWpErrorMessage()  : 401/403/404 の原因チェックリスト付きエラーメッセージ生成
 *   - saveToWordPress()      : 上記を使う形にリファクタ。戻り値を wp-admin の編集URLに変更
 *
 * 更新（日時フォーマット統一）:
 *   - formatDateTime()       : Date オブジェクトが残存するセルを読み取り時に 'yyyy-MM-dd HH:mm' へ変換
 *
 * 更新（QA②修正 T-34）:
 *   - 🔴-01: runPipeline() の sheet null チェックを try ブロック内に移し、lock.releaseLock() 重複を削除
 *   - 🟡-02: runPipeline() に 5分30秒タイムアウト検知（checkTimeout）を追加
 *   - 🔴-02: cleanupStuckRows() を新規実装（「生成中」のまま止まった行のリカバリ手動実行関数）
 *
 * 更新（H-01 / プロンプトチューニング）:
 *   - generateArticle() に systemPrompt 引数を追加し、品質ルールを system で渡すようにした
 *
 * 更新（H-03 / Web検索によるファクトチェック工程）:
 *   - generateArticle() で Web検索ツール（web_search_20250305）を有効化
 *     検索はAnthropic側で実行されるため、GASは tools を宣言するだけでよい
 *   - 以下を新規追加（いずれも Web検索を使うと必要になる処理）
 *     buildApiErrorMessage_()  : HTTPエラー→日本語メッセージ変換（ループ化に伴い関数へ切り出し）
 *     extractTextBlocks_()     : content 配列から text ブロックだけを連結
 *                                （検索時は server_tool_use / web_search_tool_result が混ざり、
 *                                  従来の content[0].text では前置きしか取れないため）
 *     extractCitedSources_()   : citations から実際に参照したURLを抽出しログへ出力（監査用）
 *     trimBeforeTitle_()       : 「# 」より前の前置きを除去しタイトル抽出を守る
 *   - pause_turn（検索ループ中断）時に継続リクエストするループを追加
 *     継続時は assistant の content を無改変で送り返す
 *     （検索結果の encrypted_content を改変すると400になるため）
 *   - 定数 WEB_SEARCH_MAX_USES / MAX_TURN_CONTINUATIONS を追加（コストと6分制限の上限）
 *
 * 更新（H-03 追補 / 出典をコード側で差し込む方式へ変更）:
 *   citations は本文テキストとは別のメタデータとして返るため、
 *   モデルが本文中にURLを書く保証がない（Sonnet での検証で出典ゼロになった）。
 *   プロンプトで依頼する方式をやめ、APIが返した実在URLをコードで記事に差し込む。
 *     - appendSourcesSection_() : 「## 参考にした資料」を ---META--- の直前に挿入
 *     - extractCitedSources_()  : 戻り値を {title, url} の配列に変更（URL単位で重複除去）
 *   → モデルの挙動に関係なく、参照したページが必ず記事に載る
 */

// ============================================================
// 定数：シート名・ステータス値（共通参照用）
// ============================================================

/** スプレッドシート内のシート名定数 */
const SHEET_NAMES = {
  KEYWORDS: 'キーワード管理',
  REFERENCE: '参考記事',
  TEMPLATES: '構成テンプレート',
  // 実行ログ: 記事生成1回ごとの結果とエラー詳細を残す（トラブル調査用）
  //   詳細エラーは Logger.log にしか残らず、GASエディタを開かないと読めなかった。
  //   Webアプリのトーストは3秒で消えるため、担当者が原因を自力で確認できなかった。
  LOGS: '実行ログ',
};

/** ステータス列に書き込む値の定数 */
const STATUS = {
  PENDING: '未処理',
  GENERATING: '生成中',
  DONE: '完了',
  POSTED: '投稿済み',
  ERROR: 'エラー',                  // 汎用エラー（後方互換・種別判定不能時のフォールバック）
  ERROR_API: 'エラー：APIエラー',    // T-22: Claude API 起因のエラー（429/401/529 等）
  ERROR_WP:  'エラー：WP保存失敗',   // T-22: WordPress API 起因のエラー（認証失敗/接続失敗等）
  // QA③🟢: GAS実行時間の上限（5分30秒）超過。API障害ではなく時間切れのため別種別にする。
  //   「エラー：」で始まるため、バッジ表示・件数集計・再試行ボタンは
  //   既存の前方一致判定（indexOf('エラー') === 0）にそのまま乗る。
  ERROR_TIMEOUT: 'エラー：タイムアウト',
};

// ============================================================
// T-05: 共通ユーティリティ
// ============================================================

/**
 * シートの1行目（ヘッダー行）を読み、指定した列名のインデックスを1始まりで返す
 * 列名が見つからない場合は即座に throw してバグの早期発見を促す
 *
 * 🔴-02 修正: 空シート（lastCol === 0）の場合は getRange の引数が 0 になり
 *             GAS 内部で例外が発生するため、事前に分かりやすいエラーを throw する
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet  対象シート
 * @param {string} headerName  探す列名（1行目に完全一致）
 * @returns {number} 1始まりの列インデックス
 * @throws {Error} シートが空の場合、または列名が見つからない場合
 */
/**
 * getColIndex() の「見つからなくてもthrowしない」版
 * 後から追加された列（例: 更新日時）に対応する
 * シート構造の同期がまだの環境でも処理を止めないために使う
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet  対象シート
 * @param {string} headerName  探す列名
 * @returns {number} 1始まりの列インデックス。見つからない場合は 0
 */
function getColIndexSafe(sheet, headerName) {
  try {
    return getColIndex(sheet, headerName);
  } catch (e) {
    return 0;
  }
}

function getColIndex(sheet, headerName) {
  const lastCol = sheet.getLastColumn();
  // 空シートは getRange の引数が 0 になりクラッシュするため事前ガード
  if (lastCol === 0) {
    throw new Error(
      `シート "${sheet.getName()}" にヘッダーが存在しません。先に初回セットアップを実行してください。`
    );
  }
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const index = headers.indexOf(headerName);
  if (index === -1) {
    throw new Error(
      `列名 "${headerName}" がシート "${sheet.getName()}" に見つかりません。ヘッダー行を確認してください。`
    );
  }
  return index + 1; // 0始まり → 1始まりに変換
}

/**
 * 日時値を 'yyyy-MM-dd HH:mm' 形式の文字列に変換する共通ヘルパー
 *
 * 【背景】
 * スプレッドシートのセルには以下の2パターンが混在しうる:
 *   1. 書き込み規約どおりに 'yyyy-MM-dd HH:mm:ss' 文字列で保存されているもの（新データ）
 *   2. 規約適用前に Date オブジェクトのまま書き込まれたもの（旧データ）
 * GAS が getValues() で読んだとき、2 は JavaScript の Date オブジェクトになり
 * String() すると "Mon Jul 27 2026 17:29:04 GMT+0900 (日本標準時)" になってしまう。
 * この関数を読み取りの出口に置くことで、新旧どちらのデータも統一フォーマットで返せる。
 *
 * @param {Date|string|any} value  変換する値（Date オブジェクト・文字列・空値を受け付ける）
 * @returns {string} 'yyyy-MM-dd HH:mm' 形式の文字列。空/未設定/不正値は空文字を返す
 */
function formatDateTime(value) {
  // 空値・null・undefined・0 は空文字で返す
  if (!value) return '';

  try {
    // --- Date オブジェクトの場合 ---
    // GAS が旧データを読んだとき Date 型になるケース
    if (value instanceof Date) {
      if (isNaN(value.getTime())) return ''; // 無効日付ガード
      return Utilities.formatDate(value, 'Asia/Tokyo', 'yyyy-MM-dd HH:mm');
    }

    // --- 文字列の場合 ---
    const strVal = String(value).trim();
    if (!strVal) return '';

    // 既に 'yyyy-MM-dd HH:mm' または 'yyyy-MM-dd HH:mm:ss' 形式ならそのまま返す
    // （秒以降は表示不要のため16文字にトリム）
    if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(strVal)) {
      return strVal.substring(0, 16);
    }

    // "Mon Jul 27 2026..." のような Date.toString() 形式を Date に変換して再フォーマット
    const parsed = new Date(strVal);
    if (isNaN(parsed.getTime())) {
      // パース失敗時はそのまま返す（予期しない形式の値をサイレントに消さない）
      return strVal;
    }
    return Utilities.formatDate(parsed, 'Asia/Tokyo', 'yyyy-MM-dd HH:mm');

  } catch (e) {
    // フォーマット処理自体の予期しない例外は空文字で吸収し、呼び出し元の処理を止めない
    Logger.log('formatDateTime(): 変換エラー（value=' + String(value) + '）: ' + e.message);
    return '';
  }
}

// ============================================================
// T-07: Claude API 呼び出し
// ============================================================

/**
 * H-03: 1回の記事生成で許可するWeb検索の最大回数
 *
 * コストと所要時間の両方の上限になる（Web検索は $10 / 1,000検索）。
 * 増やすほど裏取りは厚くなるが、GAS 6分制限に近づく。
 * 生成が6分で落ちるようになったら、まずこの値を下げること。
 */
const WEB_SEARCH_MAX_USES = 5;

/**
 * H-03: pause_turn（サーバー側検索ループの中断）で継続リクエストする最大回数
 *
 * 検索が長引くと stop_reason: 'pause_turn' が返り、続きを再リクエストしないと
 * 記事が途中で切れる。無限ループを防ぐため上限を設ける。
 */
const MAX_TURN_CONTINUATIONS = 3;

/**
 * 直近の generateArticle() 実行の統計。実行ログシートへの記録に使う。
 *
 * 【なぜ戻り値ではなくここに置くか】
 * generateArticle() の戻り値は「記事本文の文字列」で、runPipeline がそのまま使っている。
 * オブジェクトに変えると呼び出し側の後方互換が崩れるため、signature は保ったまま
 * 統計だけをここへ書き出す方式にした。
 * runPipeline は LockService で並列実行を禁止しているため、値が混ざることはない。
 *
 * model は API 呼び出し直前に確定するので、途中で例外が発生しても記録される
 * （「どのモデルで失敗したか」はHaiku起因の切り分けに最も効くため）。
 */
let lastGenerationStats = { model: '', searchCount: 0, sourceCount: 0 };

/**
 * Claude API を呼び出してブログ記事を生成する
 * APIキー・モデル名はスクリプトプロパティから取得し、コード内にハードコードしない
 *
 * @param {string} prompt        Prompt.gs で組み立てたプロンプト文字列
 * @param {string} [systemPrompt] system パラメータへ渡す絶対制約（H-01）
 *                                未指定時は buildSystemPrompt() の内容を使う
 * @returns {string} 生成された記事本文（Markdown形式）
 * @throws {Error} APIエラー、空レスポンス、またはパース失敗時
 */
function generateArticle(prompt, systemPrompt) {
  const props = PropertiesService.getScriptProperties();
  const apiKey = props.getProperty('CLAUDE_API_KEY');
  const model  = props.getProperty('CLAUDE_MODEL');

  // checkProperties() で事前確認済みのはずだが、念のため二重チェック
  if (!apiKey || !model) {
    throw new Error(
      'CLAUDE_API_KEY または CLAUDE_MODEL がスクリプトプロパティに設定されていません。'
    );
  }

  const url = 'https://api.anthropic.com/v1/messages';

  // H-01: 品質・信頼性のルールは system で渡す
  //   user メッセージに混ぜると記事内容の要望と同列に扱われ、
  //   書きやすさを優先して制約が無視されるため（Haiku での検証で確認済み）
  //   引数省略時も既定で付与し、呼び出し漏れによる制約抜けを防ぐ
  const systemText = systemPrompt || buildSystemPrompt();

  // H-03: Web検索ツールを有効化する
  //   検索はAnthropic側のサーバーで実行されるため、GASは tools を宣言するだけでよい。
  //   実際に読んだページのURL・タイトル・引用文が citations として返るので、
  //   出典を「モデルに書かせる」のではなく「APIから受け取る」形になり、
  //   出典の捏造が構造的に発生しなくなる（H-01 のホワイトリスト方式を置き換え）。
  //
  //   basic版（web_search_20250305）を全モデル共通で使う理由:
  //     新しい web_search_20260209 は code_execution 経由で動くため
  //     サーバー側の処理段数が増え、GAS 6分制限に対して所要時間の読みが立てにくい。
  //     basic版は全モデルで動きモデル別分岐も不要なので、確実性を優先した。
  const tools = [
    {
      type: 'web_search_20250305',
      name: 'web_search',
      max_uses: WEB_SEARCH_MAX_USES,
    },
  ];

  // pause_turn（サーバー側の検索ループが上限に達した中断）に備え、会話を配列で保持する
  let messages = [{ role: 'user', content: prompt }];
  let rawText = '';
  let searchCount = 0;
  let citedSources = [];

  // 実行ログ用の統計をリセットする（前回の値が残らないように、呼び出しごとに初期化）
  lastGenerationStats = { model: model, searchCount: 0, sourceCount: 0 };

  Logger.log('generateArticle(): Claude API を呼び出します（モデル: ' + model + '）');

  for (let turn = 1; turn <= MAX_TURN_CONTINUATIONS; turn++) {
    // 継続リクエスト前にも6分制限をチェックする（検索で所要時間が伸びるため）
    if (turn > 1) {
      checkTimeout('Claude API 継続リクエスト（pause_turn）');
      Logger.log('generateArticle(): pause_turn のため継続リクエストします（' + turn + '回目）');
    }

    const payload = JSON.stringify({
      model: model,
      max_tokens: 4096,
      system: systemText,
      tools: tools,
      messages: messages,
    });

    const options = {
      method: 'post',
      contentType: 'application/json',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      payload: payload,
      // muteHttpExceptions: true にしてHTTPステータスを自前で判定する
      muteHttpExceptions: true,
    };

    let response;
    try {
      response = UrlFetchApp.fetch(url, options);
    } catch (e) {
      throw new Error('Claude API への接続に失敗しました: ' + e.message);
    }

    const statusCode = response.getResponseCode();
    const responseText = response.getContentText();

    // HTTPステータスコードを自前で判定する
    if (statusCode !== 200) {
      throw new Error(buildApiErrorMessage_(statusCode, responseText));
    }

    // レスポンスJSONをパースして記事本文を取り出す
    let parsed;
    try {
      parsed = JSON.parse(responseText);
    } catch (e) {
      throw new Error(
        'Claude API レスポンスのJSONパースに失敗しました: ' + e.message
      );
    }

    // content 配列の存在確認
    if (
      !parsed.content ||
      !Array.isArray(parsed.content) ||
      parsed.content.length === 0
    ) {
      throw new Error('Claude API から空のレスポンスが返りました（content 配列が空）。');
    }

    // Web検索を使うと content には text 以外のブロック
    //   （server_tool_use / web_search_tool_result）も混ざる。
    //   content[0].text だけを見ると検索前の前置きしか取れないため、
    //   text ブロックをすべて連結する必要がある
    rawText += extractTextBlocks_(parsed.content);
    citedSources = citedSources.concat(extractCitedSources_(parsed.content));

    if (
      parsed.usage &&
      parsed.usage.server_tool_use &&
      parsed.usage.server_tool_use.web_search_requests
    ) {
      searchCount += parsed.usage.server_tool_use.web_search_requests;
    }

    // 実行ログ用の統計を都度反映する。
    // ここで更新しておくと、この後の工程で例外が発生しても
    // 「何回検索して何件引用できていたか」が実行ログに残る
    lastGenerationStats.searchCount = searchCount;
    lastGenerationStats.sourceCount = citedSources.length;

    // pause_turn 以外（end_turn / max_tokens など）はここで完了
    if (parsed.stop_reason !== 'pause_turn') {
      break;
    }

    // 継続するには、中断されたassistantの応答をそのまま送り返す。
    //   検索結果の encrypted_content を改変すると400エラーになるため、
    //   parsed.content には一切手を加えずに積む
    messages = messages.concat([{ role: 'assistant', content: parsed.content }]);

    if (turn === MAX_TURN_CONTINUATIONS) {
      Logger.log(
        'generateArticle(): 継続回数の上限（' + MAX_TURN_CONTINUATIONS +
        '回）に達したため打ち切ります。記事が途中で終わっている可能性があります。'
      );
    }
  }

  // Web検索を使うと「検索します」等の前置きが本文前に付くことがある。
  //   runPipeline は1行目からタイトルを抽出するため、最初の「# 」より前を落とす
  const trimmedText = trimBeforeTitle_(rawText);

  if (!trimmedText || trimmedText.trim() === '') {
    throw new Error('Claude API から空のレスポンスが返りました（text ブロックが空）。');
  }

  // 出典セクションをコード側で差し込む
  //   citations はテキストとは別のメタデータで返るため、
  //   モデルが本文にURLを書く保証はない。プロンプトに依頼するのではなく、
  //   APIが返した実在URLをここで機械的に記事へ入れる
  const articleText = appendSourcesSection_(trimmedText, citedSources);

  Logger.log(
    'generateArticle(): 記事生成完了（文字数: ' + articleText.length + '文字 / ' +
    'Web検索: ' + searchCount + '回 / 出典: ' + citedSources.length + '件）'
  );

  // 実際に参照されたページを実行ログにも残す（動作確認・監査用）
  if (citedSources.length > 0) {
    const sourceLines = citedSources.map(function (source) {
      return '- ' + source.title + ' / ' + source.url;
    });
    Logger.log('generateArticle(): 参照した出典一覧\n' + sourceLines.join('\n'));
  } else {
    Logger.log(
      'generateArticle(): 出典として引用されたページはありませんでした。' +
      'Web検索が実行されていない可能性があります（検索回数: ' + searchCount + '回）。'
    );
  }

  return articleText;
}

/**
 * Claude API のHTTPエラーをユーザー向け日本語メッセージに変換する
 *
 * T-22: ステータスコード別に対処法を出し分ける
 *   ※ すべてのメッセージに「Claude」を含める → runPipeline の catch で
 *     エラー種別を判定して STATUS.ERROR_API に振り分けるためのキーとして使う
 *
 * @param {number} statusCode   HTTPステータスコード
 * @param {string} responseText 応答本文
 * @returns {string} エラーメッセージ
 */
function buildApiErrorMessage_(statusCode, responseText) {
  // エラー詳細は先頭200文字のみ（ログ肥大化防止）
  const errorDetail = responseText.substring(0, 200);

  if (statusCode === 429) {
    return (
      'Claude API のレート制限に達しました（HTTP 429）。' +
      '1〜2分待ってから再試行してください。'
    );
  }
  if (statusCode === 401) {
    return (
      'Claude API の認証に失敗しました（HTTP 401）。' +
      'スクリプトプロパティ CLAUDE_API_KEY を確認してください。'
    );
  }
  if (statusCode === 529) {
    return (
      'Claude API が過負荷状態です（HTTP 529）。' +
      '少し待ってから再試行してください。'
    );
  }
  // H-03: Web検索が組織設定で無効だと400が返る。原因が分かりにくいので明示する
  if (statusCode === 400 && responseText.indexOf('web search') !== -1) {
    return (
      'Claude API でWeb検索が利用できません（HTTP 400）。' +
      'Anthropic Console の設定でWeb検索が無効化されていないか確認してください。詳細: ' +
      errorDetail
    );
  }
  return 'Claude API エラー (HTTP ' + statusCode + '): ' + errorDetail;
}

/**
 * content 配列から text ブロックだけを連結して返す
 * Web検索使用時は server_tool_use / web_search_tool_result が混ざるため必須
 *
 * @param {Array} contentBlocks Claude APIレスポンスの content 配列
 * @returns {string} 連結したテキスト
 */
function extractTextBlocks_(contentBlocks) {
  return contentBlocks
    .filter(function (block) {
      return block.type === 'text' && block.text;
    })
    .map(function (block) {
      return block.text;
    })
    .join('');
}

/**
 * content 配列から引用元（citations）を抽出する
 *
 * 【なぜコード側で取るか】
 * Web検索の citations は「本文テキストとは別のメタデータ」として返る。
 * モデルが本文中にURLを書いてくれる保証はないため、
 * プロンプトで依頼するのではなく、APIが返した値をコードで取得して記事に差し込む。
 * こうすることでモデルの挙動に関係なく出典が必ず載る。
 *
 * @param {Array} contentBlocks Claude APIレスポンスの content 配列
 * @returns {Array<{title: string, url: string}>} 出典の配列（URL重複は除去済み）
 */
function extractCitedSources_(contentBlocks) {
  const seenUrls = {};
  const results = [];

  contentBlocks.forEach(function (block) {
    if (block.type !== 'text' || !Array.isArray(block.citations)) {
      return;
    }
    block.citations.forEach(function (citation) {
      if (!citation.url || seenUrls[citation.url]) {
        return;
      }
      seenUrls[citation.url] = true;
      results.push({
        title: citation.title || citation.url,
        url: citation.url,
      });
    });
  });

  return results;
}

/**
 * 実際に参照したページの一覧を「## 参考にした資料」として記事末尾に差し込む
 *
 * 挿入位置は「---META---」の直前（＝記事本文の最後）。
 * メタディスクリプションは本文とは別物なので、セパレータより後ろに入れてはならない。
 *
 * @param {string} rawText  Claude API から返った Markdown 全文（メタ含む）
 * @param {Array<{title: string, url: string}>} citedSources 出典の配列
 * @returns {string} 出典セクションを差し込んだテキスト
 */
function appendSourcesSection_(rawText, citedSources) {
  if (!citedSources || citedSources.length === 0) {
    return rawText;
  }

  // Markdown のリンク記法で書く（Markdown.gs が <a> タグへ変換する）
  const lines = citedSources.map(function (source) {
    return '- [' + source.title + '](' + source.url + ')';
  });
  const section = '\n\n## 参考にした資料\n\n' + lines.join('\n') + '\n';

  // extractMetaDescription_ と同じ探索順（基本形 → 保険パターン）で位置を合わせる
  const SEP     = '\n---META---\n';
  const SEP_ALT = '---META---';

  let sepIdx = rawText.lastIndexOf(SEP);
  if (sepIdx === -1) {
    sepIdx = rawText.lastIndexOf(SEP_ALT);
  }

  // セパレータが無い場合は末尾に足す（メタが空になるのは extractMetaDescription_ 側で警告済み）
  if (sepIdx === -1) {
    Logger.log('appendSourcesSection_(): セパレータが無いため末尾に出典を追加しました。');
    return rawText + section;
  }

  return rawText.slice(0, sepIdx) + section + rawText.slice(sepIdx);
}

/**
 * 最初の「# 」で始まる行より前の前置きを取り除く
 * Web検索使用時に「検索します」等が本文前に付くことがあり、
 * runPipeline のタイトル抽出（1行目基準）が壊れるのを防ぐ
 *
 * @param {string} text 生の応答テキスト
 * @returns {string} タイトル行から始まるテキスト（見つからない場合は元のテキスト）
 */
function trimBeforeTitle_(text) {
  if (!text) {
    return text;
  }

  // ① 行頭の「# 」を探す（通常はこちらで見つかる）
  //    「## 」「### 」を誤検出しないよう、直前が # でないことを条件にする
  const atLineStart = text.match(/(?:^|\n)(# )/);
  if (atLineStart) {
    const index = atLineStart.index + (atLineStart[0].indexOf('# '));
    if (index > 0) {
      Logger.log('trimBeforeTitle_(): タイトル行より前の前置き ' + index + '文字を除去しました。');
    }
    return text.slice(index);
  }

  // ② 行頭に無い場合のフォールバック
  //    text ブロックは引用の切れ目で文の途中でも分割されるため '' で連結しており、
  //    前置きとタイトルが改行なしで繋がることがある（例: 「…検索します。# タイトル」）。
  //    直前が # でない「# 」を拾う（「## 」「### 」は除外される）
  const anywhere = text.match(/[^#\n](# )/);
  if (anywhere) {
    const index = anywhere.index + 1;
    Logger.log(
      'trimBeforeTitle_(): 行頭ではない位置でタイトルを検出したため、' +
      '前の ' + index + '文字を除去しました。'
    );
    return text.slice(index);
  }

  // 「# 」が見つからない場合は加工せず返す（後段のタイトル抽出でエラーになる）
  Logger.log('trimBeforeTitle_(): 「# 」で始まる見出しが見つかりませんでした。');
  return text;
}

// ============================================================
// T-17: メタディスクリプション抽出
// ============================================================

/**
 * Claude API 応答から本文とメタディスクリプションを分離する
 *
 * 【背景】
 * 記事本体とメタを別々の API リクエストで生成するとコストが2倍になり
 * GAS 6分制限にも近づくため、Prompt.gs で「本文の後に ---META--- 区切りで
 * 120文字以内のメタを出力する」よう指示している。
 * この関数はその応答をパースして {body, meta} に分離する。
 *
 * 【分割戦略】lastIndexOf で「最後の出現位置」を優先
 * Claude が本文中に "---META---" を書いてしまう可能性はゼロではないが、
 * プロンプトで最終行にメタを出力させているため、
 * 最後の出現＝真のセパレータと判定するのが最も安全側に倒せる戦略。
 *
 * 【エッジケース】
 *   ① セパレータなし    → メタは空文字。本文は rawText 全体を返す（ログに警告のみ・処理継続）
 *   ② セパレータあるが空 → メタは空文字を返す（ログに警告）
 *   ③ メタが複数行      → 最初の1行のみ採用（プロンプト規約は1行だが保険）
 *   ④ 120文字超過      → substring(0, 120) で防御的トリミング（ログに警告）
 *
 * @param {string} rawText  Claude API から返った Markdown 全文
 * @returns {{body: string, meta: string}} 分離結果。meta は 120文字以下・改行なしを保証
 */
function extractMetaDescription_(rawText) {
  const SEP     = '\n---META---\n'; // プロンプトで指示した基本形（前後改行あり）
  const SEP_ALT = '---META---';     // 前後改行が欠けた場合の保険パターン

  // 最後の出現位置を優先。本文中に混入してもプロンプト末尾指定のメタを優先分離できる
  let sepIdx = rawText.lastIndexOf(SEP);
  let sepLen = SEP.length;
  if (sepIdx === -1) {
    sepIdx = rawText.lastIndexOf(SEP_ALT);
    sepLen = SEP_ALT.length;
  }

  // エッジケース①: セパレータなし → メタは空・本文は全体・処理継続
  if (sepIdx === -1) {
    Logger.log(
      '⚠️ extractMetaDescription_(): セパレータ "---META---" が見つかりません。メタは空になります。'
    );
    return { body: rawText, meta: '' };
  }

  const body = rawText.substring(0, sepIdx).trimEnd();
  let meta   = rawText.substring(sepIdx + sepLen).trim();

  // エッジケース②: セパレータ後が空
  if (!meta) {
    Logger.log('⚠️ extractMetaDescription_(): セパレータの後にメタ本文がありません。');
    return { body: body, meta: '' };
  }

  // エッジケース③: 複数行 → 最初の1行のみ採用（プロンプト規約は1行）
  meta = meta.split('\n')[0].trim();

  // エッジケース④: 120文字超過 → 防御的トリミング（承認済み案A）
  if (meta.length > 120) {
    Logger.log(
      '⚠️ extractMetaDescription_(): メタが120文字超過（' + meta.length + '文字）。' +
      'substring(0, 120) でトリミングします。'
    );
    meta = meta.substring(0, 120);
  }

  return { body: body, meta: meta };
}

// ============================================================
// T-08: ステータス更新
// ============================================================

/**
 * キーワード管理シートの指定行のステータス列を更新する
 * SpreadsheetApp.flush() で即時反映を保証する（生成中→完了の状態変化を即座に画面に反映するため）
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet  キーワード管理シート
 * @param {number} rowIndex  対象行（1始まり）
 * @param {string} statusValue  STATUS 定数のいずれか
 * @param {string} [errorMessage]  エラー時の追記メッセージ（省略可）
 */
function updateStatus(sheet, rowIndex, statusValue, errorMessage) {
  // getColIndex 経由で列番号取得（列位置ハードコード禁止）
  const statusCol = getColIndex(sheet, 'ステータス');
  sheet.getRange(rowIndex, statusCol).setValue(statusValue);

  // T-13: 更新日時を記録する（Webアプリの生成履歴テーブルで表示する）
  // 列が未追加の環境でも処理を止めないよう Safe 版を使う
  const updatedAtCol = getColIndexSafe(sheet, '更新日時');
  if (updatedAtCol > 0) {
    // Dateオブジェクトのままセルに書くとロケール変換バグを招くため文字列で保存する
    sheet
      .getRange(rowIndex, updatedAtCol)
      .setValue(
        Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss')
      );
  }

  // エラーメッセージが指定された場合は Logger に出力する
  if (errorMessage) {
    Logger.log('[行' + rowIndex + '] エラー: ' + errorMessage);
  }

  // flush() でスプレッドシートへの変更を即時コミットする
  // （GAS はデフォルトでバッファリングするため、生成中→完了の変化が遅延することを防ぐ）
  SpreadsheetApp.flush();
}

// ============================================================
// 実行ログ（トラブル調査用）
// ============================================================

/**
 * 実行ログシートに1件分の記録を追記する
 *
 * 【なぜ必要か】
 * エラーの詳細メッセージは Logger.log にしか出しておらず、
 * 読むにはGASエディタを開く必要があった（マーケ担当には現実的でない）。
 * Webアプリのトーストは3秒で消え、リロードすると失われる。
 * 結果として「何が起きたか」を担当者が自力で確認できなかったため、
 * スプレッドシート上に残す。
 *
 * 【設計上の約束】
 * この関数は絶対に例外を投げない。
 * ログの書き込み失敗で記事生成そのものが落ちるのは本末転倒なので、
 * 全体を try-catch で包み、失敗しても Logger に残すだけで処理を続行する。
 *
 * @param {Object} entry  記録内容
 * @param {number} entry.rowIndex     対象行
 * @param {string} entry.keyword      キーワード
 * @param {string} entry.result       結果（STATUS 定数のいずれか）
 * @param {string} [entry.message]    エラー詳細（成功時は空）
 * @param {string} [entry.model]      使用モデル
 * @param {number} [entry.searchCount] Web検索回数
 * @param {number} [entry.sourceCount] 出典件数
 * @param {number} [entry.elapsedSec]  所要秒数
 * @private
 */
function logExecution_(entry) {
  /** メッセージ列の最大文字数（セルの可読性とサイズ肥大を防ぐ） */
  const MESSAGE_MAX_LEN = 500;
  /** 保持する最大ログ行数。超えた分は古い方から削除する */
  const MAX_LOG_ROWS = 1000;

  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet()
      .getSheetByName(SHEET_NAMES.LOGS);

    // シートが無い環境（旧セットアップのまま）でも処理を止めない
    if (!sheet) {
      Logger.log(
        'logExecution_(): シート「' + SHEET_NAMES.LOGS + '」が無いため記録をスキップしました。' +
        'メニュー「①初回セットアップ実行」で作成できます。'
      );
      return;
    }

    // 最新のログを常に2行目（ヘッダーの直下）に置く。
    // 末尾に追記する方式だと、確認のたびに最下部までスクロールする必要があるため
    sheet.insertRowAfter(1);

    const row = [
      Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss'),
      entry.rowIndex || '',
      entry.keyword || '',
      entry.result || '',
      String(entry.message || '').substring(0, MESSAGE_MAX_LEN),
      entry.model || '',
      // 0 も意味のある値（＝検索が呼ばれなかった）なので、空文字に変換しない
      entry.searchCount == null ? '' : entry.searchCount,
      entry.sourceCount == null ? '' : entry.sourceCount,
      entry.elapsedSec  == null ? '' : entry.elapsedSec,
    ];
    sheet.getRange(2, 1, 1, row.length).setValues([row]);

    // 上限を超えた古いログを削除する（放置でシートが重くなるのを防ぐ）
    const lastRow = sheet.getLastRow();
    if (lastRow > MAX_LOG_ROWS + 1) {
      sheet.deleteRows(MAX_LOG_ROWS + 2, lastRow - (MAX_LOG_ROWS + 1));
    }

    SpreadsheetApp.flush();

  } catch (e) {
    // ここで throw してはならない（記事生成の成否に影響させない）
    Logger.log('logExecution_(): ログ記録に失敗しましたが処理は継続します: ' + e.message);
  }
}

// ============================================================
// T-09: WordPress 下書き保存
// ============================================================

/**
 * WordPress REST API 呼び出しに必要な設定をスクリプトプロパティから取得・検証する
 *
 * 【LocalWP + ngrok 構成の前提】
 * WP_BASE_URL には ngrok が発行する https://xxxxx.ngrok-free.app を設定する。
 * GAS は Google のサーバー上で動作するため、http://test-wp.local や localhost は
 * 「Googleのサーバー自身」を指してしまい物理的に到達できない。
 * 原因の分かりにくい接続エラーになるため、ここで事前に検出して明示的に throw する。
 *
 * @returns {{baseUrl: string, apiKey: string}} 末尾スラッシュ除去済みベースURLと認証キー
 * @throws {Error} 未設定、またはローカル専用アドレスが設定されている場合
 */
function getWpConfig() {
  const props     = PropertiesService.getScriptProperties();
  const wpBaseUrl = props.getProperty('WP_BASE_URL');
  const wpApiKey  = props.getProperty('WP_API_KEY');

  // checkProperties() で事前確認済みのはずだが、念のため二重チェック
  if (!wpBaseUrl || !wpApiKey) {
    throw new Error(
      'WP_BASE_URL または WP_API_KEY がスクリプトプロパティに設定されていません。'
    );
  }

  // 末尾スラッシュを除去（複数付いていても吸収する）
  const baseUrl = wpBaseUrl.trim().replace(/\/+$/, '');

  // ローカル専用アドレスのガード（GASからは到達不可能）
  if (/^https?:\/\/(localhost|127\.0\.0\.1|[^\/:]+\.local)(:\d+)?(\/|$)/i.test(baseUrl)) {
    throw new Error(
      'WP_BASE_URL がローカル専用アドレス（' + baseUrl + '）になっています。\n' +
      'GASはGoogleのサーバー上で動くため、この住所には到達できません。\n' +
      '→ ngrok を起動し、発行された https://xxxxx.ngrok-free.app を WP_BASE_URL に設定してください。'
    );
  }

  return { baseUrl: baseUrl, apiKey: wpApiKey };
}

/**
 * WordPress REST API を呼び出し、レスポンスを検証・パースして返す共通関数
 * saveToWordPress() と testWordPressConnection() の両方から使う
 *
 * ngrok 経由特有の落とし穴を3つ潰している:
 *   1. ngrok無料プランの警告インタースティシャル（HTMLが返りJSONパースに失敗する）
 *   2. サイトURL不一致によるリダイレクト（POSTがGETに化けて無言で失敗する）
 *   3. HTMLエラーページをJSONとしてパースしようとして原因不明のエラーになる
 *
 * @param {string} path         ベースURLからの相対パス（例: '/wp-json/wp/v2/posts'）
 * @param {string} method       'get' または 'post'
 * @param {Object} [payloadObj] POST時のリクエストボディ（JSON化して送信）
 * @returns {{statusCode: number, body: Object, url: string}}
 * @throws {Error} 接続失敗・リダイレクト・HTML応答・JSONパース失敗時
 */
function callWordPressApi(path, method, payloadObj) {
  const cfg = getWpConfig();
  const url = cfg.baseUrl + path;

  const options = {
    method: method,
    headers: {
      // WP_API_KEY は「ユーザー名:アプリケーションパスワード」をBase64エンコード済みの値
      Authorization: 'Basic ' + cfg.apiKey,
      // ngrok無料プランはブラウザ風のUser-Agentに対して警告HTMLを差し込む。
      // GASのUser-Agentも該当するため、このヘッダーでスキップさせる（付け忘れると必ずJSONパース失敗になる）
      'ngrok-skip-browser-warning': 'true',
    },
    muteHttpExceptions: true, // HTTPステータスを自前で判定する
    // リダイレクトを自動追跡するとPOSTがGETに変換され、
    // 「下書きは作られていないのに200が返る」事故になるため追跡しない
    followRedirects: false,
  };

  if (payloadObj) {
    options.contentType = 'application/json';
    options.payload     = JSON.stringify(payloadObj);
  }

  Logger.log('callWordPressApi(): ' + method.toUpperCase() + ' ' + url);

  let response;
  try {
    response = UrlFetchApp.fetch(url, options);
  } catch (e) {
    throw new Error(
      'WordPress REST API への接続に失敗しました（' + url + '）: ' + e.message + '\n' +
      '→ ①LocalWPが起動しているか ②ngrokが起動しているか ' +
      '③WP_BASE_URLが最新のngrok URLか を確認してください。'
    );
  }

  const statusCode   = response.getResponseCode();
  const responseText = response.getContentText();

  // --- 3xx: リダイレクト（WordPress側のサイトURL不一致が主因） ---
  if (statusCode >= 300 && statusCode < 400) {
    const headers  = response.getAllHeaders();
    const location = headers['Location'] || headers['location'] || '(不明)';
    throw new Error(
      'WordPressがリダイレクトを返しました (HTTP ' + statusCode + ' → ' + location + ')。\n' +
      '→ WordPressのサイトアドレス（siteurl / home）と WP_BASE_URL が一致していません。\n' +
      '   wp-config.php で WP_HOME / WP_SITEURL を ngrok のURLに設定してください。'
    );
  }

  // --- HTML応答: ngrok警告ページ、またはWordPressのエラーページ ---
  if (responseText.trim().charAt(0) === '<') {
    throw new Error(
      'JSONではなくHTMLが返りました (HTTP ' + statusCode + ')。\n' +
      '→ ngrokの警告ページ、またはWordPressのエラーページです。\n' +
      '   ブラウザで ' + cfg.baseUrl + '/wp-json/ を開き、JSONが表示されるか確認してください。\n' +
      '   応答の先頭200文字: ' + responseText.substring(0, 200)
    );
  }

  let body;
  try {
    body = JSON.parse(responseText);
  } catch (e) {
    throw new Error(
      'WordPress APIレスポンスのJSONパースに失敗しました (HTTP ' + statusCode + '): ' +
      responseText.substring(0, 200)
    );
  }

  return { statusCode: statusCode, body: body, url: url };
}

/**
 * WordPress APIのエラーレスポンスから、原因の当たりを付けたメッセージを組み立てる
 * HTTPステータスだけでは何を直せばいいか分からないため、チェックリスト形式で提示する
 *
 * @param {{statusCode: number, body: Object}} res  callWordPressApi() の戻り値
 * @returns {string} ユーザー向けエラーメッセージ
 */
function buildWpErrorMessage(res) {
  const code    = res.body && res.body.code ? res.body.code : '';
  const message =
    res.body && res.body.message
      ? res.body.message
      : JSON.stringify(res.body).substring(0, 200);

  let hint = '';
  switch (res.statusCode) {
    case 401:
      hint =
        '\n\n【401 認証失敗のチェックリスト】\n' +
        '  1. WP_API_KEY は btoa("ユーザー名:アプリケーションパスワード") の結果か（生パスワードではない）\n' +
        '  2. ユーザー名はログインID か（表示名・メールアドレスではない）\n' +
        '  3. wp-config.php で HTTPS が認識されているか\n' +
        '     （WordPressはHTTPS以外だとアプリケーションパスワードを無効化する）\n' +
        '  4. Apache環境なら .htaccess に以下があるか\n' +
        '     SetEnvIf Authorization "(.*)" HTTP_AUTHORIZATION=$1';
      break;
    case 403:
      hint =
        '\n→ そのユーザーに投稿作成権限（編集者以上）があるか確認してください。';
      break;
    case 404:
      hint =
        '\n→ RESTエンドポイントが見つかりません。\n' +
        '   WordPress管理画面「設定 → パーマリンク」を「基本」以外にして保存し直してください。';
      break;
    default:
      hint = '';
  }

  return (
    'WordPress API エラー (HTTP ' + res.statusCode + ')' +
    (code ? ' [' + code + ']' : '') + ': ' + message + hint
  );
}

/**
 * WordPress REST API へ記事を下書き（draft）として保存し、管理画面の編集URLを返す
 * WP_BASE_URL・WP_API_KEY はスクリプトプロパティから取得し、コード内にハードコードしない
 *
 * 【戻り値を link ではなく wp-admin の編集URLにしている理由】
 *   ① 下書きは公開URLでは閲覧できない（404になる）
 *   ② LocalWPのsiteurlは http://test-wp.local のままなので、
 *      レスポンスの link をそのまま記録するとngrok経由では開けないURLになる
 *   → WP_BASE_URL（ngrok URL）から編集URLを組み立てれば、その場で下書きを確認できる
 *
 * @param {string} title    記事タイトル
 * @param {string} content  記事本文（Markdownまたはプレーンテキスト）
 * @returns {string} WordPress 下書きの編集画面URL
 * @throws {Error} APIエラー時
 */
function saveToWordPress(title, content) {
  const cfg = getWpConfig();

  const res = callWordPressApi('/wp-json/wp/v2/posts', 'post', {
    title: title,
    content: content,
    status: 'draft', // 下書き保存のみ（自動公開しない）
  });

  // 200 または 201 が成功レスポンス（WP REST API は投稿作成で201を返すことが多い）
  if (res.statusCode !== 200 && res.statusCode !== 201) {
    throw new Error(buildWpErrorMessage(res));
  }

  const postId = res.body.id;
  if (!postId) {
    throw new Error(
      'WordPressのレスポンスに投稿IDが含まれていません: ' +
      JSON.stringify(res.body).substring(0, 200)
    );
  }

  // 期待どおり draft になっているかを検証する
  // （プラグイン等でstatusが書き換わるケースを早期に検知するため）
  if (res.body.status && res.body.status !== 'draft') {
    Logger.log(
      '⚠️ saveToWordPress(): status が draft ではありません（実際: ' +
      res.body.status + '）。WordPress側の設定を確認してください。'
    );
  }

  const draftUrl =
    cfg.baseUrl + '/wp-admin/post.php?post=' + postId + '&action=edit';

  Logger.log(
    'saveToWordPress(): 下書き保存完了（ID: ' + postId +
    ' / status: ' + (res.body.status || '不明') + '）'
  );
  Logger.log('saveToWordPress(): 編集URL → ' + draftUrl);

  return draftUrl;
}

// ============================================================
// T-10: 統合パイプライン
// ============================================================

/**
 * カスタムメニュー「選択行を生成する」のエントリーポイント
 * アクティブシートが「キーワード管理」であることを確認し、アクティブセルの行を対象として
 * runPipeline() を呼び出す
 */
function generateSelectedRow() {
  const activeSheet = SpreadsheetApp.getActiveSheet();

  // 「キーワード管理」シート以外での実行を禁止
  if (activeSheet.getName() !== SHEET_NAMES.KEYWORDS) {
    SpreadsheetApp.getUi().alert(
      '「' + SHEET_NAMES.KEYWORDS + '」シートを選択してから実行してください。\n' +
      '現在のシート: ' + activeSheet.getName()
    );
    return;
  }

  const rowIndex = SpreadsheetApp.getActiveRange().getRow();

  // ヘッダー行（1行目）の実行を禁止
  if (rowIndex === 1) {
    SpreadsheetApp.getUi().alert(
      'ヘッダー行（1行目）は生成対象外です。\n' +
      'キーワードが入力されているデータ行（2行目以降）を選択してください。'
    );
    return;
  }

  // パイプライン実行（エラーは runPipeline 内で catch してステータス更新済み）
  try {
    runPipeline(rowIndex);
    SpreadsheetApp.getActiveSpreadsheet().toast(
      '行 ' + rowIndex + ' の記事生成が完了しました。',
      '生成完了',
      5
    );
  } catch (e) {
    // runPipeline が re-throw しないため、ここに到達するのは想定外のエラーのみ
    Logger.log('generateSelectedRow() で想定外のエラーが発生しました: ' + e.stack);
    SpreadsheetApp.getUi().alert(
      '記事生成中に予期しないエラーが発生しました。\n\n' + e.message
    );
  }
}

/**
 * 1行分の記事生成パイプライン全体を制御するメイン関数
 * 「プロパティ確認 → ロック取得 → プロンプト組み立て → Claude API 呼び出し
 *  → タイトル抽出 → WordPress保存 → ステータス更新」を順に実行する
 *
 * エラー発生時はステータスを「エラー」に更新してLoggerに記録する（re-throwしない）
 * これにより呼び出し元（generateSelectedRow / doPost）が二重でエラー処理しなくて済む
 *
 * T-14追加: 呼び出し元が成否を判定できるよう結果オブジェクトを返す
 *   Webアプリは withFailureHandler でエラートーストを出す必要があるが、
 *   この関数は throw しない設計のため、戻り値で成否を伝える
 *
 * 🔴-01 修正（QA②）: sheet の null チェックを try ブロック内に移動
 *   修正前: null チェックで lock.releaseLock() を呼んだ後に throw していたため、
 *   finally の lock.releaseLock() と二重解放になっていた。
 *   修正後: try ブロック内で throw するだけにし、finally で確実に解放する。
 *
 * 🟡-02 追加（QA②）: 5分30秒タイムアウト検知
 *   GAS の 6分制限（360秒）の30秒前で安全停止する。
 *   Claude API 呼び出し直前と WordPress 保存直前の2箇所でチェックする。
 *
 * @param {number} rowIndex  対象行（1始まり、2以上のデータ行を想定）
 * @returns {{ok: boolean, rowIndex: number, keyword: string, title: string, wpUrl: string, error: string}}
 */
function runPipeline(rowIndex) {
  /** 呼び出し元へ返す結果。処理の進行に合わせて埋めていく */
  const result = {
    ok: false,
    rowIndex: rowIndex,
    keyword: '',
    title: '',
    wpUrl: '',
    metaDescription: '', // T-17: I列書込・記事一覧カードで使用（未生成時は空文字）
    error: '',
  };

  // ① スクリプトプロパティの存在確認（4プロパティすべてチェック）
  checkProperties();

  // ② スクリプトロック取得（同一GASプロジェクト内での並列実行を防止）
  //    複数タブから同時に実行された場合、行番号のズレや二重書き込みを防ぐため
  const lock = LockService.getScriptLock();
  const acquired = lock.tryLock(30000); // 最大30秒待機

  if (!acquired) {
    throw new Error(
      '他の処理が実行中です。少し待ってから再実行してください。'
    );
  }

  // ③ キーワード管理シートをここで取得（ロック取得後に参照する）
  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.KEYWORDS);

  // 🟡-02 追加: タイムアウト検知の基準時刻
  //   実行ログの「所要秒数」でも使うため、finally から参照できる位置（try の外）で宣言する
  const pipelineStart = Date.now();

  // 実行ログに記録する結果ステータス。catch で確定した値を finally へ渡すために外で持つ
  let loggedStatus = '';

  try {
    // 🔴-01 修正: null チェックを try ブロック内に移動。
    // 修正前は if (!sheet) { lock.releaseLock(); throw ...; } の後に try-finally があり
    // finally の lock.releaseLock() と二重解放になっていた。
    // try ブロック内で throw することで finally が唯一の解放箇所になる。
    if (!sheet) {
      throw new Error(
        'シート「' + SHEET_NAMES.KEYWORDS + '」が見つかりません。先に初回セットアップを実行してください。'
      );
    }

    // 🟡-02 追加: タイムアウト検知の上限
    // GAS の 6分制限（360秒）から30秒のバッファを取り、5分30秒（330秒）で安全停止する
    // （基準時刻 pipelineStart は try の外で宣言済み）
    const PIPELINE_MAX_MS = 330000; // 5分30秒（ミリ秒）

    /**
     * タイムアウトチェック用ヘルパー
     * stepName を渡すことで「どのステップで上限に達したか」をログに残す
     * @param {string} stepName  チェックするステップ名
     */
    const checkTimeout = function (stepName) {
      const elapsed = Date.now() - pipelineStart;
      if (elapsed > PIPELINE_MAX_MS) {
        throw new Error(
          'タイムアウト（5分30秒超過）：' + stepName + ' の実行前に処理時間の上限に達しました。' +
          '（実処理時間: ' + Math.round(elapsed / 1000) + '秒）'
        );
      }
    };

    // ④-b 列番号を全て getColIndex 経由で取得（列位置ハードコード禁止）
    const colKeyword      = getColIndex(sheet, 'キーワード');
    const colSubKeyword   = getColIndex(sheet, 'サブキーワード');
    const colSearchIntent = getColIndex(sheet, '検索意図');
    const colReference    = getColIndex(sheet, '参考記事名');
    const colTemplate     = getColIndex(sheet, '構成テンプレート名');
    const colTitle        = getColIndex(sheet, 'タイトル');
    const colWpUrl        = getColIndex(sheet, 'WordPress URL');

    // ④-c 対象行の値を配列で読み込む
    const rowValues = sheet
      .getRange(rowIndex, 1, 1, sheet.getLastColumn())
      .getValues()[0];

    const mainKeyword   = String(rowValues[colKeyword - 1]      || '').trim();
    const subKeyword    = String(rowValues[colSubKeyword - 1]   || '').trim();
    const searchIntent  = String(rowValues[colSearchIntent - 1] || '').trim();
    const referenceName = String(rowValues[colReference - 1]    || '').trim();
    const templateName  = String(rowValues[colTemplate - 1]     || '').trim();

    // ④-d メインキーワードが空の場合は処理しない
    if (!mainKeyword) {
      throw new Error('メインキーワードが空です。A列にキーワードを入力してから実行してください。');
    }

    // エラー時のメッセージでもキーワードを示せるよう、この時点で結果に控える
    result.keyword = mainKeyword;

    Logger.log(
      'runPipeline(): 行' + rowIndex + ' の処理を開始します（キーワード: ' + mainKeyword + '）'
    );

    // ④-e ステータスを「生成中」に更新（即時 flush で画面反映）
    updateStatus(sheet, rowIndex, STATUS.GENERATING);

    // ④-f プロンプト組み立て（Prompt.gs）
    const prompt = buildArticlePrompt({
      mainKeyword: mainKeyword,
      subKeyword: subKeyword,
      searchIntent: searchIntent,
      referenceName: referenceName,
      templateName: templateName,
    });

    // 🟡-02: Claude API 呼び出し直前にタイムアウトチェック
    checkTimeout('Claude API 呼び出し');

    // ④-g Claude API 呼び出し → 応答文（本文＋末尾メタ）取得
    const rawResponse = generateArticle(prompt);

    // ④-g-2 T-17: 応答から本文とメタディスクリプションを分離する
    //   Claude は末尾に "---META---\n{120文字以内}" を付与する規約（Prompt.gs で指示）
    //   lastIndexOf で最後の出現を優先し、本文中に混入した場合もメタ側を安全に分離する
    const separated = extractMetaDescription_(rawResponse);
    const markdown = separated.body;
    const metaDescription = separated.meta;

    // ④-h Markdown からタイトル（最初の # 見出し）を抽出する
    //     プロンプトで「1行目に # タイトル文」形式で出力するよう指示している
    const titleMatch = markdown.match(/^#\s+(.+)$/m);
    if (!titleMatch || !titleMatch[1]) {
      throw new Error(
        'タイトル抽出失敗（# で始まる見出しが見つかりません）。' +
        'Claude の出力形式を確認してください。\n' +
        '出力先頭: ' + markdown.substring(0, 100)
      );
    }
    const title = titleMatch[1].trim();
    Logger.log('runPipeline(): タイトル抽出成功「' + title + '」');

    // ④-i タイトル行より後ろだけを本文として切り出す
    //     T-28修正: 以前は先頭が # の場合しか除去できず、Claudeが
    //     「承知しました。以下が記事です。」等の前置きを付けると
    //     その前置きごと本文に混入していた。
    //     タイトル行の終端位置から後ろを本文にすることで前置きも確実に捨てる。
    const titleLineStart = markdown.indexOf(titleMatch[0]);
    const titleLineEnd   = markdown.indexOf('\n', titleLineStart);
    const contentWithoutTitle =
      titleLineEnd === -1 ? '' : markdown.substring(titleLineEnd + 1).trim();

    if (!contentWithoutTitle) {
      throw new Error('本文が空です（タイトル行しか生成されていません）。');
    }

    // ④-j G列（タイトル列）にタイトルを書き込む
    sheet.getRange(rowIndex, colTitle).setValue(title);
    SpreadsheetApp.flush();

    // ④-j-2 T-17: I列（メタディスクリプション列）にメタを書き込む
    //   I列は初回セットアップで作成済み。念のため Safe 版で列取得し、
    //   旧環境（列未追加）でもエラーで止まらないようにする。
    //   メタが空文字（Claudeがセパレータを付けなかった等）の場合は書き込みをスキップし、
    //   既存の値を尊重する（Claude応答の不備で人が入力した値を消さない配慮）
    const colMetaDescription = getColIndexSafe(sheet, 'メタディスクリプション');
    if (colMetaDescription > 0 && metaDescription) {
      sheet.getRange(rowIndex, colMetaDescription).setValue(metaDescription);
      SpreadsheetApp.flush();
    }

    // ④-k Markdown を WordPress（Gutenberg）用のブロックHTMLへ変換する
    //     T-28: WordPressのcontent欄はHTMLしか解釈しないため、
    //     Markdownのまま送ると「## 見出し」「**太字**」が記号のまま表示される
    const contentHtml = markdownToGutenberg(contentWithoutTitle);

    // 🟡-02: WordPress 保存直前にタイムアウトチェック
    checkTimeout('WordPress 下書き保存');

    // ④-l WordPress REST API へ下書き保存 → URL取得
    const wpUrl = saveToWordPress(title, contentHtml);

    // ④-m H列（WordPress URL列）にURLを書き込む
    sheet.getRange(rowIndex, colWpUrl).setValue(wpUrl);
    SpreadsheetApp.flush();

    // ④-n ステータスを「完了」に更新
    updateStatus(sheet, rowIndex, STATUS.DONE);

    // T-14: 呼び出し元へ返す結果を確定する
    result.ok              = true;
    result.title           = title;
    result.wpUrl           = wpUrl;
    result.metaDescription = metaDescription; // T-17: 呼び出し元がUI表示に使う

    Logger.log(
      'runPipeline(): 行' + rowIndex + ' の処理が完了しました（WP URL: ' + wpUrl + '）'
    );

  } catch (e) {
    // エラー発生時はステータスを「エラー」に更新してLoggerに記録する
    // re-throw しないことで呼び出し元のエラーハンドリングを単純に保つ
    Logger.log('runPipeline() でエラーが発生しました: ' + e.stack);

    // T-22: エラーメッセージから発生元 API を判定して細分化ステータスに書き分ける
    //   - Claude API 起因: エラーメッセージに「Claude」を含む（generateArticle が throw）
    //   - WordPress API 起因: エラーメッセージに「WordPress」「WP 」「WP_」のいずれかを含む
    //     （saveToWordPress / callWordPressApi / buildWpErrorMessage / getWpConfig が throw）
    //   - その他: STATUS.ERROR にフォールバック（プロパティ不足・タイトル抽出失敗等）
    //   ※ メッセージ文言判定のため、generateArticle/saveToWordPress のエラー文言変更時は
    //     ここも要修正（1箇所集約で保守性を担保・案X採用）
    //
    //   QA③修正: 'WP_' を判定条件に追加した。
    //     getWpConfig の2つのエラー（「WP_BASE_URL または WP_API_KEY が未設定」
    //     「WP_BASE_URL がローカル専用アドレス」）は WordPress 起因にもかかわらず、
    //     'WordPress' を含まず 'WP ' はアンダースコアのため一致せず、
    //     汎用の STATUS.ERROR に落ちていた。
    //     ngrok URL の設定漏れ・更新忘れはこの案件で最も起きやすいトラブルのため、
    //     画面で Claude 側か WordPress 側かを切り分けられるようにする。
    //
    //   QA③🟢修正: タイムアウトを最優先で判定する。
    //     タイムアウトのメッセージは「タイムアウト（5分30秒超過）：{工程名}」の形式で、
    //     工程名に 'Claude API 呼び出し' や 'WordPress 下書き保存' が入る。
    //     そのままだと工程名に引きずられて ERROR_API / ERROR_WP に分類され、
    //     運用者が「APIが落ちた」「ngrokが切れた」と誤解して見当違いの調査をする。
    //     実際の対処は WEB_SEARCH_MAX_USES を下げること（tasks.md 参照）なので、
    //     専用ステータスにして原因と対処が一致するようにする。
    let statusValue = STATUS.ERROR;
    if (e.message && e.message.indexOf('タイムアウト') !== -1) {
      statusValue = STATUS.ERROR_TIMEOUT;
    } else if (e.message && e.message.indexOf('Claude') !== -1) {
      statusValue = STATUS.ERROR_API;
    } else if (e.message && (e.message.indexOf('WordPress') !== -1 ||
                             e.message.indexOf('WP ')       !== -1 ||
                             e.message.indexOf('WP_')       !== -1)) {
      statusValue = STATUS.ERROR_WP;
    }

    // 実行ログに記録する結果として finally へ渡す
    loggedStatus = statusValue;

    // sheet が null の場合は updateStatus を呼べないため、sheet の存在確認を行う
    if (sheet) {
      updateStatus(sheet, rowIndex, statusValue, e.message);
    }

    // T-14: 呼び出し元（Webアプリ）がエラートーストを出せるようメッセージを返す
    result.ok    = false;
    result.error = e.message;

  } finally {
    // 実行ログを1件記録する（成功・失敗を問わず必ず残す）。
    // logExecution_ は内部で例外を握りつぶす契約なので、ここで try-catch は不要
    logExecution_({
      rowIndex:    rowIndex,
      keyword:     result.keyword,
      result:      result.ok ? STATUS.DONE : (loggedStatus || STATUS.ERROR),
      message:     result.error,
      model:       lastGenerationStats.model,
      searchCount: lastGenerationStats.searchCount,
      sourceCount: lastGenerationStats.sourceCount,
      elapsedSec:  Math.round((Date.now() - pipelineStart) / 1000),
    });

    // 正常終了・エラー時問わず必ずロックを解放する（唯一の解放箇所）
    lock.releaseLock();
    Logger.log('runPipeline(): スクリプトロックを解放しました。');
  }

  return result;
}

// ============================================================
// 🔴-02: cleanupStuckRows（「生成中」のまま止まった行のリカバリ）
// ============================================================

/**
 * GAS 6分制限で強制終了して「生成中」のまま残った行を「未処理」に戻す
 * 手動実行専用。メニュー⑦から呼ばれる。時間ベーストリガーは設定しない。
 *
 * 安全弁:
 *   1. LockService.tryLock(1000) 取得失敗 → 実行中ジョブありと判断して中断
 *   2. 更新日時から 10分以上経過した行のみ対象（誤爆防止・GAS 6分制限＋バッファ4分）
 *   3. 対象0件なら「リカバリ対象なし」トーストで終了
 *   4. 確認ダイアログで対象件数を提示してから実行
 *   5. getValues / setValues のバッチ処理で API 呼び出し回数を最小化
 */
function cleanupStuckRows() {
  // ① LockService で他プロセスの動作を検出（1秒だけ試みる）
  // runPipeline が30秒ロックを保持しているため、取れなければジョブ実行中と判断する
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    SpreadsheetApp.getActiveSpreadsheet().toast(
      '現在ほかの生成が実行中です。完了後に再実行してください。',
      'リカバリ中断',
      5
    );
    return;
  }

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(SHEET_NAMES.KEYWORDS);
    if (!sheet) {
      SpreadsheetApp.getUi().alert('シート「' + SHEET_NAMES.KEYWORDS + '」が見つかりません。');
      return;
    }

    const statusCol = getColIndex(sheet, 'ステータス');

    // 更新日時列は後から追加された列のため、存在しない旧シートでも動くよう Safe 版を使う
    let updatedAtCol = 0;
    try {
      updatedAtCol = getColIndex(sheet, '更新日時');
    } catch (e) {
      // 更新日時列がない場合は 0 のまま（時間閾値なしフォールバック）
      Logger.log('cleanupStuckRows: 更新日時列がないため時間閾値なしで動作します。');
    }

    const lastRow = sheet.getLastRow();
    if (lastRow < 2) {
      SpreadsheetApp.getActiveSpreadsheet().toast(
        'リカバリ対象はありません（データ行なし）。',
        'リカバリ完了',
        5
      );
      return;
    }

    // ② バッチ読み込み（getValues 1回で全行を取得してAPI呼び出し回数を最小化）
    const lastCol = sheet.getLastColumn();
    const allValues = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();

    // ③ 10分閾値（GAS 6分制限＋バッファ4分）
    //    10分以上更新されていない「生成中」行 = GAS強制終了後に取り残された行と判定する
    const THRESHOLD_MS = 10 * 60 * 1000; // 10分（ミリ秒）
    const now = Date.now();

    // ④ 対象行のインデックス（0始まり）を収集
    const targetRowIndices = [];
    allValues.forEach(function (row, i) {
      const status = String(row[statusCol - 1] || '').trim();
      if (status !== STATUS.GENERATING) return;

      // 更新日時列がない場合は時間チェックをスキップ（全「生成中」行を対象にする）
      if (updatedAtCol === 0) {
        targetRowIndices.push(i);
        return;
      }

      // 更新日時をパース（文字列 or Date オブジェクトの両方に対応）
      const updatedAtValue = row[updatedAtCol - 1];
      let updatedAtMs = 0;
      if (updatedAtValue instanceof Date) {
        updatedAtMs = updatedAtValue.getTime();
      } else if (updatedAtValue) {
        const parsed = new Date(String(updatedAtValue));
        if (!isNaN(parsed.getTime())) updatedAtMs = parsed.getTime();
      }

      // 更新日時がパース不能なら「時間経過不明」→ 安全側として対象に含める
      // 更新日時があり、かつ 10分以上経過している行のみ対象
      if (updatedAtMs === 0 || (now - updatedAtMs) >= THRESHOLD_MS) {
        targetRowIndices.push(i);
      }
    });

    // ⑤ 対象0件の場合はトーストで通知して終了
    if (targetRowIndices.length === 0) {
      SpreadsheetApp.getActiveSpreadsheet().toast(
        'リカバリ対象はありません（10分以上停止した生成中行なし）。',
        'リカバリ完了',
        5
      );
      return;
    }

    // ⑥ 確認ダイアログ（対象件数を提示してから実行）
    const response = SpreadsheetApp.getUi().alert(
      'リカバリ実行確認',
      targetRowIndices.length + '件の停止した生成をリカバリします。\n' +
      '現在実行中のジョブは自動除外されます。\n' +
      '実行しますか？',
      SpreadsheetApp.getUi().ButtonSet.YES_NO
    );
    if (response !== SpreadsheetApp.getUi().Button.YES) {
      Logger.log('cleanupStuckRows: ユーザーがキャンセルしました。');
      return;
    }

    // ⑦ バッチ書き込み（ステータス列のみ、対象行を個別に setValue）
    // setValues でまとめて書くと他列が上書きされるリスクがあるため、対象列のみ更新する
    targetRowIndices.forEach(function (i) {
      const rowNum = i + 2; // 0始まり配列 → 2行目以降の実際の行番号
      sheet.getRange(rowNum, statusCol).setValue(STATUS.PENDING);
    });
    SpreadsheetApp.flush();

    Logger.log(
      'cleanupStuckRows: ' + targetRowIndices.length + '件の「生成中」を「未処理」に戻しました。'
    );
    SpreadsheetApp.getActiveSpreadsheet().toast(
      targetRowIndices.length + '件を「未処理」に戻しました。',
      'リカバリ完了',
      5
    );

  } catch (e) {
    Logger.log('cleanupStuckRows でエラー: ' + e.stack);
    SpreadsheetApp.getUi().alert('リカバリ中にエラーが発生しました。\n\n' + e.message);
  } finally {
    // 正常終了・エラー時問わず必ずロックを解放する
    lock.releaseLock();
  }
}
