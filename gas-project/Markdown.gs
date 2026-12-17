/**
 * Markdown.gs
 * 役割: Claude が出力した Markdown を WordPress（Gutenberg）用のHTMLへ変換する
 *
 * 実装済み（T-28）:
 *   - markdownToGutenberg() : Markdown全体をブロックHTMLへ変換する（メイン関数）
 *   - inlineMarkdownToHtml() : 行内記法（太字・斜体・リンク・コード）をHTMLへ変換する
 *   - escapeHtml()          : HTML特殊文字をエスケープする
 *
 * なぜこの変換が必要か:
 *   WordPress の REST API の content フィールドは「HTML」しか解釈しない。
 *   Markdown をそのまま送ると `## 見出し` `**太字**` が記号のまま画面に表示されてしまう。
 *   さらに Gutenberg（ブロックエディタ）は `<!-- wp:xxx -->` というHTMLコメントで
 *   ブロックの境界を認識するため、これを付けないと全文が1つの「クラシック」ブロックになり
 *   WordPress側で見出しや段落を編集できない。
 *
 * 対応している記法:
 *   見出し(#〜####) / 段落 / 箇条書き(-,*,+) / 番号付きリスト(1.) / 引用(>) /
 *   コードフェンス(```)=テキスト図 / 水平線(---) / 表(|) /
 *   行内: **太字** *斜体* `コード` [リンク](URL)
 *
 * 更新（H-06 / テキスト図の中で太字を使えるようにする）:
 *   - diagramToHtml() を新設（エスケープ＋太字のみ変換）
 *   - コードフェンスの出力先を wp:code → **wp:preformatted** へ変更
 *     理由：WordPress の core/code は save() で content を escape() するため、
 *     図の中の太字を原理的に表現できない（<strong> を入れるとブロック検証エラー）。
 *     core/preformatted は content が rich-text かつ
 *     __unstablePreserveWhiteSpace で空白・改行を保持するため、両方を満たす。
 *   - ⚠️ CSSクラスが .wp-block-code → .wp-block-preformatted に変わるため、
 *     WordPress側の追加CSS（図の背景色）もクラス名の差し替えが必要
 *   - フェンスの検出条件・読み飛ばし方・水平線より前に判定する順序（H-05検証済み）は無変更
 */

// ============================================================
// T-28: Markdown → Gutenberg 変換
// ============================================================

/**
 * HTML特殊文字をエスケープする
 * Claudeの出力に < > & が含まれていてもHTMLが壊れないようにする
 *
 * @param {string} text  変換前テキスト
 * @returns {string} エスケープ済みテキスト
 */
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * テキスト図の見た目（H-06 追補）
 *
 * 【なぜテーマCSSに頼らないか】
 * 以前の薄黄色背景は、テーマが .wp-block-code に付けていたスタイルだった。
 * wp:preformatted へ移行するとその指定が外れ、背景色が消える。
 * 追加CSSで当て直す方法はテーマ側の詳細度に負けることがあり不安定なため、
 * core/preformatted がサポートする color(background) / spacing(padding) を使い、
 * 背景色と余白を「ブロック自身の属性」として持たせる。
 * こうするとテーマや追加CSSに一切依存せず、記事側に見た目が保存される。
 *
 * 色を変えたいときはこの2つの定数だけを書き換える。
 */
const DIAGRAM_BG_COLOR = '#fffbea'; // 薄黄色（従来の見た目に合わせる）
const DIAGRAM_PADDING  = '1.5em';

/**
 * テキスト図の中の強調キーワードの見た目（H-06 追補3）
 *
 * 【なぜ太字だけでは足りなかったか】
 * 等幅フォントの日本語は太字にしても字面の差が小さく、
 * 実機で「若干太く見える」程度で、どこが要点か直感的に判断できなかった。
 * そこで太字（<strong>）に加えてマーカー（<mark>）で着色する。
 *
 * 【なぜ <mark> を使うか】
 * <mark> は Gutenberg の RichText がインライン着色に使う標準タグ
 * （エディタの「テキスト色」「蛍光ペン」機能と同じ形）。
 * 独自の <span style> はRichTextに剥がされる可能性があるが、
 * <mark> は正規の書式として扱われるためブロック検証を壊さない。
 *
 * 【追補3で色を変えた理由：コントラストの逆転を起こしていた】
 * 追補2の配色（帯 #fde68a ／文字 #92400e）は次の2点でUXを悪化させていた。
 *   ① 帯がカード背景（#fffbea）と同系色で、強調ではなく「汚れ」に見えた
 *   ② 文字を茶系にしたため、本文の黒より薄くなった
 * 実測コントラスト比は 本文 約20:1 に対し 強調語 約5.7:1 で、
 * **強調した語のほうが弱く見える**状態だった（人の目は濃い方を重要と判断する）。
 * → 蛍光ペンの原理どおり「文字は本文と同じ濃さを保ち、帯だけで差をつける」形に修正。
 *   帯を一段鮮やかにしてカード背景から分離し、文字はブランドの紺で濃さを確保した。
 *
 * 【追補4：帯をアンバー（#fcd34d）から蛍光レモン（#f4f13c）へ】
 * アンバーはオレンジ寄りに見え、蛍光ペンらしい「ここが要点」感が弱かった。
 * 黄の純度を上げて彩度差でカード背景から浮かせる方式に変更。
 * 文字コントラストも 10.3:1 → 12.3:1 へ改善している。
 *
 * 色を変えたいときはこの2つの定数だけを書き換え、
 * 必ず `node tools/check-markdown.js` を実行して次の2点が通ることを確認する。
 *   ① 文字が帯の上で十分に濃い（WCAGコントラスト比 7:1 以上）
 *   ② 帯がカード背景より十分に鮮やか（彩度差）
 * ※ 当初は②を「輝度差」で見ていたが、蛍光色ほど輝度が上がるため
 *   まさに使いたい色を弾いてしまう指標だった。帯が浮いて見える理由は彩度差なので修正した。
 */
const DIAGRAM_MARK_BG   = '#f4f13c'; // マーカーの帯（蛍光レモンイエロー）
const DIAGRAM_MARK_TEXT = '#1a2744'; // 文字色（ブランドの紺・本文と同等の濃さ）

/**
 * 本文・表の太字の文字色（H-06 追補5）
 *
 * 強調を2段階にするための「弱い方」の色。
 *   `**語**`  → この色の太字（マーカーなし・控えめな視線誘導）
 *   `==語==`  → 蛍光マーカー（DIAGRAM_MARK_BG）＋太字（最重要ポイントのみ）
 *
 * 黒のままだと本文と区別がつかず視線誘導にならないため、
 * ブランドの紺にして「重要な語」であることを示す。
 * マーカーより弱く、本文より強い、という中間の強さを担う。
 */
const BOLD_TEXT_COLOR = '#1a2744'; // ブランドの紺

/**
 * テキスト図のブロックHTMLを組み立てる（H-06 追補）
 *
 * Gutenberg がエディタ上で背景色を設定したときと同じ形（ブロックJSON属性＋
 * has-background クラス＋インラインstyle）で出力する。
 * 3つが揃っていないとブロック検証エラーになるため、必ずセットで書く。
 *
 * @param {string} body  フェンス内のテキスト（複数行）
 * @returns {string} wp:preformatted ブロックのHTML
 */
function buildDiagramBlock(body) {
  const pad = DIAGRAM_PADDING;

  // ブロック属性（エディタが読む設定値）
  const attrs = JSON.stringify({
    style: {
      color: { background: DIAGRAM_BG_COLOR },
      spacing: { padding: { top: pad, right: pad, bottom: pad, left: pad } },
    },
  });

  // 実際の見た目を決めるインラインstyle（フロントエンド表示用）
  const inlineStyle =
    'background-color:' + DIAGRAM_BG_COLOR + ';' +
    'padding-top:' + pad + ';padding-right:' + pad + ';' +
    'padding-bottom:' + pad + ';padding-left:' + pad;

  return (
    '<!-- wp:preformatted ' + attrs + ' -->\n' +
    '<pre class="wp-block-preformatted has-background" style="' + inlineStyle + '">' +
    diagramToHtml(body) +
    '</pre>\n<!-- /wp:preformatted -->'
  );
}

/**
 * テキスト図（コードフェンスの中身）をHTMLへ変換する（H-06）
 *
 * 【なぜ inlineMarkdownToHtml() を使わないか】
 * 図の中には矢印・罫線・記号（→ ├── └── ↓ [Before]）が並ぶ。
 * 行内記法を全部適用すると、`（バッククォート）や * が誤変換され図が壊れる。
 * そのため **エスケープしたうえで、太字だけ** を変換する。
 *
 * 【H-06 追補2】太字は <strong> だけでなく <mark> で着色も行う。
 * 等幅フォントの日本語は太字にしても差が小さく、実機で要点が判別できなかったため。
 *
 * @param {string} text  フェンス内のテキスト（複数行・改行を含む）
 * @returns {string} エスケープ済み＋強調のみ変換したHTML
 */
function diagramToHtml(text) {
  // まず全体をエスケープする（図に < > & が含まれても壊れないようにする）
  const escaped = escapeHtml(text);

  const marker = buildEmphasisTags(DIAGRAM_MARK_BG, DIAGRAM_MARK_TEXT);

  // 図の中は ** も == も「マーカー」に変換する（H-06追補5）
  //   本文では ** は紺色の太字（弱い強調）だが、図の中では強い強調で統一する。
  //   理由：図の強調はプロンプトで ** を使うよう指示して実機で動作確認済みのため、
  //   ここを == に変えると再検証が必要になりリスクが高い。
  //   一方 == で書かれても意図はマーカーなので、両方受け付ける。
  //   [^*\n]+ / [^=\n]+ とすることで、改行をまたいだ誤マッチと空マッチを防ぐ
  return escaped
    .replace(/==([^=\n]+)==/g, marker.open + '$1' + marker.close)
    .replace(/\*\*([^*\n]+)\*\*/g, marker.open + '$1' + marker.close);
}

/**
 * 強調の書式タグを組み立てる（H-06 追補5）
 *
 * 【強調は2段階に分ける】
 *   `**語**`  → 紺色の太字（控えめな視線誘導。本文・表・図で使う）
 *   `==語==`  → 蛍光マーカー＋紺の太字（記事全体で2〜3箇所の最重要ポイントだけ）
 *
 * 【なぜ <mark> で色を付けるか】
 * <strong> に独自の style を付けても RichText に剥がされる可能性がある。
 * <mark class="has-inline-color"> は Gutenberg の「テキスト色」機能が出力する
 * 正規の書式なので、ブロック検証を壊さずに着色できる。
 * 背景を透明にすれば「色だけ変える」用途にも同じ仕組みが使える
 * （Gutenberg 自身も文字色のみの指定で背景に rgba(0,0,0,0) を入れる）。
 *
 * @param {string} bgColor    背景色。透明にする場合は 'rgba(0,0,0,0)'
 * @param {string} textColor  文字色
 * @returns {{open: string, close: string}} 開始タグと終了タグ
 */
function buildEmphasisTags(bgColor, textColor) {
  return {
    open:
      '<strong><mark class="has-inline-color" style="background-color:' +
      bgColor + ';color:' + textColor + '">',
    close: '</mark></strong>',
  };
}

/**
 * Markdown の行内記法をHTMLへ変換する
 * 適用順序が重要（コード → リンク → マーカー → 太字 → 斜体）
 *   例: `**` を先に処理しないと `*斜体*` の正規表現が `**太字**` を誤って拾う
 *
 * @param {string} text  1行分のテキスト
 * @returns {string} HTML文字列
 */
function inlineMarkdownToHtml(text) {
  let html = escapeHtml(text);

  // ① コードスパン `code` → <code>（中身をこれ以上変換させないため最初に処理する）
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');

  // ② リンク [表示テキスト](URL) → <a>
  //    javascript: など危険なスキームは除外し、http/https/相対パスのみ許可する
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (match, label, url) {
    if (!/^(https?:\/\/|\/|#)/i.test(url)) {
      return label; // 不正なURLはリンクにせずテキストのみ残す
    }
    return '<a href="' + url + '">' + label + '</a>';
  });

  // ③ マーカー ==text== → 蛍光マーカー＋紺の太字（H-06追補5）
  //    ** より先に処理する（== の中に ** が入っていても二重変換しないため）
  const marker = buildEmphasisTags(DIAGRAM_MARK_BG, DIAGRAM_MARK_TEXT);
  html = html.replace(/==([^=\n]+)==/g, marker.open + '$1' + marker.close);

  // ④ 太字 **text** / __text__ → 紺色の太字（H-06追補5で着色）
  //    背景は透明にし、文字色だけを変える
  const bold = buildEmphasisTags('rgba(0,0,0,0)', BOLD_TEXT_COLOR);
  html = html.replace(/\*\*([^*]+)\*\*/g, bold.open + '$1' + bold.close);
  html = html.replace(/__([^_]+)__/g, bold.open + '$1' + bold.close);

  // ⑤ 斜体 *text* → <em>（太字処理後なので ** は残っていない）
  html = html.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');

  return html;
}

/**
 * Markdown文字列をWordPress（Gutenberg）用のブロックHTMLへ変換する
 *
 * @param {string} markdown  Claudeが出力したMarkdown本文（タイトル行は除去済みを想定）
 * @returns {string} Gutenbergブロックコメント付きHTML
 */
function markdownToGutenberg(markdown) {
  // 改行コードを LF に統一する（Windows由来の \r\n が混ざると行判定が崩れるため）
  const lines  = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];

  /** 段落として溜めている行のバッファ */
  let paragraphBuffer = [];

  /**
   * 溜まっている段落バッファを1つの段落ブロックとして確定する
   * 空行・見出し・リストなど「段落の終わり」で必ず呼ぶ
   */
  const flushParagraph = function () {
    if (paragraphBuffer.length === 0) return;
    // 段落内の改行は <br> に変換する（Claudeが文の途中で改行しても崩れないようにする）
    const html = paragraphBuffer
      .map(function (line) { return inlineMarkdownToHtml(line.trim()); })
      .join('<br>');
    blocks.push('<!-- wp:paragraph -->\n<p>' + html + '</p>\n<!-- /wp:paragraph -->');
    paragraphBuffer = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line    = lines[i];
    const trimmed = line.trim();

    // ---------- 空行: 段落の区切り ----------
    if (trimmed === '') {
      flushParagraph();
      i++;
      continue;
    }

    // ---------- テキスト図（コードフェンス ```lang ... ```） ----------
    //   H-06: 出力先を wp:code から wp:preformatted へ変更した。
    //     wp:code（core/code）は WordPress 側の save() が content を escape() するため、
    //     図の中の太字を表現できない（<strong> を入れてもブロック検証エラーになる）。
    //     wp:preformatted（core/preformatted）は content が rich-text で、
    //     かつ __unstablePreserveWhiteSpace により空白・改行が保持されるため、
    //     「等幅・改行維持」と「太字」を同時に満たせる唯一のブロック。
    //   ※ フェンスの検出条件と読み飛ばし方（H-05で検証済み）は変更していない。
    //     水平線 --- より前に判定される順序も維持しているため、図中の --- は誤変換されない。
    if (/^```/.test(trimmed)) {
      flushParagraph();
      const codeLines = [];
      i++; // 開始フェンスを読み飛ばす
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // 終了フェンスを読み飛ばす
      blocks.push(buildDiagramBlock(codeLines.join('\n')));
      continue;
    }

    // ---------- 水平線 --- / *** / ___ ----------
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph();
      blocks.push(
        '<!-- wp:separator -->\n' +
        '<hr class="wp-block-separator has-alpha-channel-opacity"/>\n' +
        '<!-- /wp:separator -->'
      );
      i++;
      continue;
    }

    // ---------- 見出し # 〜 #### ----------
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      flushParagraph();
      // 記事本文にH1は置かない（H1はページタイトルのため）。# はH2に繰り下げる
      const level = Math.max(2, headingMatch[1].length);
      const text  = inlineMarkdownToHtml(headingMatch[2].trim());
      // レベル2は Gutenberg の既定値のため属性を省略する（エディタの標準出力に合わせる）
      const attr  = level === 2 ? '' : ' {"level":' + level + '}';
      blocks.push(
        '<!-- wp:heading' + attr + ' -->\n' +
        '<h' + level + ' class="wp-block-heading">' + text + '</h' + level + '>\n' +
        '<!-- /wp:heading -->'
      );
      i++;
      continue;
    }

    // ---------- 箇条書き / 番号付きリスト ----------
    const isUnordered = /^[-*+]\s+/.test(trimmed);
    const isOrdered   = /^\d+[.)]\s+/.test(trimmed);
    if (isUnordered || isOrdered) {
      flushParagraph();
      const items   = [];
      const pattern = isUnordered ? /^[-*+]\s+/ : /^\d+[.)]\s+/;

      // 同じ種類のリスト項目が続く限りまとめて1つのリストブロックにする
      while (i < lines.length) {
        const cur = lines[i].trim();
        const sameType = isUnordered
          ? /^[-*+]\s+/.test(cur)
          : /^\d+[.)]\s+/.test(cur);
        if (!sameType) break;
        items.push(inlineMarkdownToHtml(cur.replace(pattern, '')));
        i++;
      }

      const tag      = isOrdered ? 'ol' : 'ul';
      const openAttr = isOrdered ? ' {"ordered":true}' : '';
      const itemsHtml = items
        .map(function (item) {
          return '<!-- wp:list-item -->\n<li>' + item + '</li>\n<!-- /wp:list-item -->';
        })
        .join('\n');

      blocks.push(
        '<!-- wp:list' + openAttr + ' -->\n' +
        '<' + tag + ' class="wp-block-list">' + itemsHtml + '</' + tag + '>\n' +
        '<!-- /wp:list -->'
      );
      continue;
    }

    // ---------- 引用 > ----------
    if (/^>\s?/.test(trimmed)) {
      flushParagraph();
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      const inner = quoteLines
        .filter(function (l) { return l !== ''; })
        .map(function (l) {
          return '<!-- wp:paragraph -->\n<p>' + inlineMarkdownToHtml(l) + '</p>\n<!-- /wp:paragraph -->';
        })
        .join('\n');
      blocks.push(
        '<!-- wp:quote -->\n<blockquote class="wp-block-quote">' + inner +
        '</blockquote>\n<!-- /wp:quote -->'
      );
      continue;
    }

    // ---------- 表 | a | b | ----------
    // 2行目が |---|---| 形式の区切り行になっている場合のみ表として扱う
    if (
      /^\|.*\|$/.test(trimmed) &&
      i + 1 < lines.length &&
      /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())
    ) {
      flushParagraph();

      /** 「| a | b |」を ['a','b'] に分解する */
      const splitRow = function (row) {
        return row.trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map(function (cell) { return inlineMarkdownToHtml(cell.trim()); });
      };

      const headerCells = splitRow(lines[i]);
      i += 2; // ヘッダー行と区切り行を読み飛ばす

      const bodyRows = [];
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) {
        bodyRows.push(splitRow(lines[i]));
        i++;
      }

      const thead =
        '<thead><tr>' +
        headerCells.map(function (c) { return '<th>' + c + '</th>'; }).join('') +
        '</tr></thead>';
      const tbody =
        '<tbody>' +
        bodyRows.map(function (row) {
          return '<tr>' + row.map(function (c) { return '<td>' + c + '</td>'; }).join('') + '</tr>';
        }).join('') +
        '</tbody>';

      blocks.push(
        '<!-- wp:table -->\n<figure class="wp-block-table"><table>' +
        thead + tbody +
        '</table></figure>\n<!-- /wp:table -->'
      );
      continue;
    }

    // ---------- 通常のテキスト行: 段落バッファへ追加 ----------
    paragraphBuffer.push(line);
    i++;
  }

  // ループ終了時に残っているバッファを確定する
  flushParagraph();

  const html = blocks.join('\n\n');
  Logger.log(
    'markdownToGutenberg(): ' + blocks.length + 'ブロックに変換しました' +
    '（' + markdown.length + '文字 → ' + html.length + '文字）'
  );

  return html;
}
