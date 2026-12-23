/*
 * PDF処理エンジン（engine.html を写し、項目ごとの目次と、前回の入力の記録・読み出しを足したもの）
 * 使用ライブラリ：@cantoo/pdf-lib（pdf-lib の保守版フォーク。日本語フォントの埋め込みの不具合が修正済み）
 *                 @cantoo/fontkit
 * 目次の書体：BIZ UDP明朝（本文）／BIZ UDPゴシック Bold（見出し）。SIL Open Font License。
 */
const PdfEngine = (() => {
  // フォントは Google Fonts のリポジトリから、コミットを固定して直接読み込む。
  // （jsDelivr の GitHub 経由は、50MB を超えるリポジトリを配信しないため使えない）
  const FONT_BASE = 'https://raw.githubusercontent.com/google/fonts/d04d947b8eeb459183205ef11a07e5ba9ba82c7e/ofl/';
  const FONT_URLS = {
    body: FONT_BASE + 'bizudpmincho/BIZUDPMincho-Regular.ttf',
    title: FONT_BASE + 'bizudpgothic/BIZUDPGothic-Bold.ttf',
  };
  const A4 = [595.28, 841.89];
  let fontCache = null;
  const RECORD_KEY = 'KodamaPdfTool';        // 文書の PieceInfo に記録を入れる名前
  const NUMBER_MARK = 'KodamaPdfToolNumber'; // このアプリが付けたページ番号の注釈の印
  const RECORD_VERSION = 1;

  async function loadFonts() {
    if (fontCache) return fontCache;
    const get = async url => {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`目次用フォントを読み込めませんでした（HTTP ${r.status}）`);
      return new Uint8Array(await r.arrayBuffer());
    };
    const [body, title] = await Promise.all([get(FONT_URLS.body), get(FONT_URLS.title)]);
    fontCache = { body, title };
    return fontCache;
  }

  // ページ範囲の表記：1ページ p.5 ／ 2ページ p.2,3 ／ 3ページ以上 p.11〜14
  function formatPageLabel(start, end) {
    if (end == null || end === start) return `p.${start}`;
    if (end - start === 1) return `p.${start},${end}`;
    return `p.${start}\u301c${end}`;
  }

  // 目次の1行：タイトルを左端、ページ表記を右端にそろえ、その間を細かい灰色の点（リーダー）でつなぐ
  function drawTocLine(page, title, label, font, size, xLeft, xRight, y, o = {}) {
    const { rgb } = PDFLib;
    const { dotStep = 4.5, dotSize = 0.6, dotGray = 0.55, gapEm = 0.4 } = o;
    const w = s => font.widthOfTextAtSize(s, size);
    page.drawText(title, { x: xLeft, y, size, font, color: rgb(0, 0, 0) });
    const gap = size * gapEm;
    // タイトルが長すぎて右端にそろえると重なる場合は、タイトルの直後に置く（従来と同じく右にはみ出す）
    const lx = Math.max(xRight - w(label), xLeft + w(title) + gap);
    page.drawText(label, { x: lx, y, size, font, color: rgb(0, 0, 0) });
    const x0 = xLeft + w(title) + gap, cy = y + size * 0.3;
    for (let x = lx - gap; x >= x0; x -= dotStep) {
      page.drawCircle({ x, y: cy, size: dotSize, color: rgb(dotGray, dotGray, dotGray) });
    }
  }

  // 目次ページを doc の末尾に追加し、追加したページ数を返す（Colab 版 generate_toc_pdf と同じ配置）。
  function addToc(doc, entries, heading, fontBody, fontTitle, o = {}) {
    const { sizeBody = 15, sizeTitle = 22, topMargin = 140,
            lineSpacing = 34, bottomMargin = 60, widthBlend = 0.4, minLeaderChars = 4,
            minWidthRatio = 0.7 } = o;
    let { xLeft = 110, xRight = 485 } = o;
    const { rgb } = PDFLib;
    const [W, H] = A4;
    // 横幅：1.0 で従来どおり xLeft〜xRight いっぱい、0.0 で内容に合わせた幅
    //（一番長い「タイトル＋ページ表記」＋リーダー点 minLeaderChars 字分）。間の値は按分。
    // ただし項目が短すぎて細くなりすぎないよう、全幅×minWidthRatio を下限にする。
    const wb = s => fontBody.widthOfTextAtSize(s, sizeBody);
    const fullWidth = xRight - xLeft;
    const fitWidth = Math.min(fullWidth,
      Math.max(...entries.map(([t, s, e]) => wb(t) + wb(formatPageLabel(s, e)))) + minLeaderChars * sizeBody);
    const width = Math.max(fitWidth + widthBlend * (fullWidth - fitWidth), minWidthRatio * fullWidth);
    const center = (xLeft + xRight) / 2;
    xLeft = center - width / 2; xRight = center + width / 2;
    const headingGap = 40;
    const yTop = H - topMargin;
    let page, y, n = 0;
    const newPage = y1 => {
      page = doc.addPage(A4); n++;
      const w = fontTitle.widthOfTextAtSize(heading, sizeTitle);
      page.drawText(heading, { x: (W - w) / 2, y: y1 + headingGap, size: sizeTitle, font: fontTitle, color: rgb(0, 0, 0) });
      y = y1;
    };
    newPage(yTop);
    for (const [title, s, e] of entries) {
      if (y < bottomMargin) newPage(yTop);
      drawTocLine(page, title, formatPageLabel(s, e), fontBody, sizeBody, xLeft, xRight, y);
      y -= lineSpacing;
    }
    return n;
  }

  // ページ番号を、編集可能なテキストボックス（FreeText 注釈）として見た目の下中央に入れる。
  // 回転情報のあるページでも、見た目の下中央に正しい向きで入る。
  function addNumberAnnot(doc, page, helv, number, o = {}) {
    const { PDFName, PDFString, PDFNumber } = PDFLib;
    const { fontSize = 11, marginBottom = 20, boxW = 60, boxH = 20 } = o;
    const { x: cx, y: cy, width: cw, height: ch } = page.getCropBox();
    const rot = ((page.getRotation().angle % 360) + 360) % 360;
    const vw = rot % 180 ? ch : cw;
    const vx0 = vw / 2 - boxW / 2, vy0 = marginBottom;
    let rect = [cx + vx0, cy + vy0, cx + vx0 + boxW, cy + vy0 + boxH], matrix = [1, 0, 0, 1, 0, 0];
    if (rot === 90)  { rect = [cx + cw - vy0 - boxH, cy + vx0, cx + cw - vy0, cy + vx0 + boxW]; matrix = [0, 1, -1, 0, 0, 0]; }
    if (rot === 180) { rect = [cx + cw - vx0 - boxW, cy + ch - vy0 - boxH, cx + cw - vx0, cy + ch - vy0]; matrix = [-1, 0, 0, -1, 0, 0]; }
    if (rot === 270) { rect = [cx + vy0, cy + ch - vx0 - boxW, cx + vy0 + boxH, cy + ch - vx0]; matrix = [0, -1, 1, 0, 0, 0]; }
    const text = String(number);
    const tw = helv.widthOfTextAtSize(text, fontSize);
    const tx = (boxW - tw) / 2, ty = boxH * 1.22 - fontSize * 1.2;   // PyMuPDF と同じ配置
    const ctx = doc.context;
    const ap = ctx.flateStream(`0 0 0 rg BT /Helv ${fontSize} Tf ${tx.toFixed(3)} ${ty.toFixed(3)} Td (${text}) Tj ET`, {
      Type: 'XObject', Subtype: 'Form', BBox: [0, 0, boxW, boxH], Matrix: matrix,
      Resources: { Font: { Helv: helv.ref } },
    });
    const annot = ctx.obj({
      Type: 'Annot', Subtype: 'FreeText', Rect: rect, F: 4, Q: 1,
      Contents: PDFString.of(text), DA: PDFString.of(`0 0 0 rg /Helv ${fontSize} Tf`),
      BS: { W: 0, S: 'S' }, AP: { N: ctx.register(ap) }, P: page.ref,
    });
    if (rot) annot.set(PDFName.of('Rotate'), PDFNumber.of(rot));
    annot.set(PDFName.of(NUMBER_MARK), PDFLib.PDFBool.True);
    page.node.addAnnot(ctx.register(annot));
  }

  async function countPages(bytes) {
    const d = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
    return d.getPageCount();
  }

  async function load(bytes, name) {
    try {
      return await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
    } catch (e) {
      throw new Error(`「${name}」を PDF として読み込めません: ${e.message}`);
    }
  }

  const byStart = items => items.slice().sort((a, b) => a.start - b.start);

  // 各 PDF の項目の、結合後の開始・終了ページ。contents は [{pages, items}]、結果は items と同じ並び。
  // 終わりは、指定（end）があればそれ。無ければ、同じ PDF の次の項目の前のページ（同じページから始まるならそのページ）か、最後のページ。
  function itemRanges(contents, numberStart) {
    let first = numberStart;
    return contents.map(c => {
      // 入力途中や差し替え直後の範囲外の項目は、ほかの項目の終わりに影響させない
      const sorted = byStart(c.items.filter(it => it.start >= 1 && it.start <= c.pages));
      const ranges = c.items.map(it => {
        const next = sorted[sorted.indexOf(it) + 1];
        const end = it.end ?? (next ? Math.max(next.start - 1, it.start) : c.pages);
        return { start: first + it.start - 1, end: first + end - 1 };
      });
      first += c.pages;
      return ranges;
    });
  }

  // ページの注釈を1つずつ調べる
  function eachAnnot(page, fn) {
    const annots = page.node.Annots();
    if (!annots) return;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const a = page.doc.context.lookup(annots.get(i));
      if (a instanceof PDFLib.PDFDict && a.has(PDFLib.PDFName.of(NUMBER_MARK))) fn(a, annots, i);
    }
  }

  function writeRecord(doc, record) {
    const { PDFName, PDFString } = PDFLib;
    const ctx = doc.context;
    const data = ctx.flateStream(new TextEncoder().encode(JSON.stringify(record)));
    doc.catalog.set(PDFName.of('PieceInfo'), ctx.obj({
      [RECORD_KEY]: { LastModified: PDFString.fromDate(new Date()), Private: ctx.register(data) },
    }));
  }

  function readRecord(doc) {
    const { PDFName, PDFDict, PDFRawStream, decodePDFRawStream } = PDFLib;
    const info = doc.catalog.lookup(PDFName.of('PieceInfo'));
    const app = info instanceof PDFDict && info.lookup(PDFName.of(RECORD_KEY));
    const data = app instanceof PDFDict && app.lookup(PDFName.of('Private'));
    if (!(data instanceof PDFRawStream)) {
      throw new Error('前回の構成の記録がありません（このアプリで作った PDF ではないか、別のソフトで保存し直されています）');
    }
    const record = JSON.parse(new TextDecoder().decode(decodePDFRawStream(data).decode()));
    if (record.version !== RECORD_VERSION) {
      throw new Error(`記録の形式の版（${record.version}）に、このアプリは対応していません`);
    }
    return record;
  }

  /**
   * 構成：表紙（あれば）→ 目次（あれば）→ 本編。ページ番号は本編にだけ振る。
   * cover は {name, bytes} か null。contents は [{name, bytes, items: [{title, start, end}]}]。
   * start・end は元の PDF の何ページ目か（1始まり）。end は省くと自動。
   */
  async function build({ cover = null, contents, toc = true, heading = '目　次', addNumbers = true, numberStart = 1 }) {
    const { PDFDocument, StandardFonts, PDFName } = PDFLib;
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const append = async src => {
      // 材料に元からある番号（以前このアプリで作った PDF など）は、読み出しで取り除かないよう印を外す
      src.getPages().forEach(p => eachAnnot(p, a => a.delete(PDFName.of(NUMBER_MARK))));
      const pages = await doc.copyPages(src, src.getPageIndices());
      pages.forEach(p => doc.addPage(p));
      return pages.length;
    };

    const coverDoc = cover && await load(cover.bytes, cover.name);
    const parts = [];
    for (const c of contents) {
      const src = await load(c.bytes, c.name);
      const pages = src.getPageCount();
      for (const it of c.items) {
        if (!Number.isInteger(it.start) || it.start < 1 || it.start > pages) {
          throw new Error(`「${c.name}」の項目「${it.title}」の開始ページは、1〜${pages} の数にしてください`);
        }
        if (it.end != null && (!Number.isInteger(it.end) || it.end < it.start || it.end > pages)) {
          throw new Error(`「${c.name}」の項目「${it.title}」の終わりのページは、${it.start}〜${pages} の数にしてください`);
        }
        if (toc && !it.title.trim()) throw new Error(`「${c.name}」に、題名が空の項目があります`);
      }
      parts.push({ name: c.name, src, pages, items: byStart(c.items).map(({ title, start, end }) => ({ title, start, ...(end != null && { end }) })) });
    }

    const nCover = coverDoc ? await append(coverDoc) : 0;
    const ranges = itemRanges(parts, numberStart);
    const entries = parts.flatMap((c, i) => c.items.map((it, k) => [it.title.trim(), ranges[i][k].start, ranges[i][k].end]));
    let tocPages = 0;
    if (toc && entries.length) {
      const fonts = await loadFonts();
      const fb = await doc.embedFont(fonts.body, { subset: true });
      const ft = await doc.embedFont(fonts.title, { subset: true });
      tocPages = addToc(doc, entries, heading, fb, ft);
    }
    for (const c of parts) await append(c.src);
    if (addNumbers) {
      const helv = await doc.embedFont(StandardFonts.Helvetica);
      doc.getPages().slice(nCover + tocPages).forEach((p, i) => addNumberAnnot(doc, p, helv, numberStart + i));
    }
    writeRecord(doc, {
      version: RECORD_VERSION,
      cover: cover && { name: cover.name, pages: nCover },
      contents: parts.map(({ name, pages, items }) => ({ name, pages, items })),
      settings: { toc, heading, addNumbers, numberStart },
      tocPages,
    });
    return { bytes: await doc.save() };
  }

  /** 完成 PDF から、build に渡した形（cover・contents・設定）を取り出す */
  async function restore(bytes, name) {
    const { PDFDocument } = PDFLib;
    const src = await load(bytes, name);
    const record = readRecord(src);
    const total = [record.cover, ...record.contents].reduce((n, c) => n + (c ? c.pages : 0), record.tocPages);
    if (total !== src.getPageCount()) {
      throw new Error(`記録とページ数が合いません（記録は ${total} ページ、実際は ${src.getPageCount()} ページ）。別のソフトでページが足し引きされた可能性があります`);
    }
    src.getPages().forEach(p => eachAnnot(p, (a, annots, i) => annots.remove(i)));
    let at = 0;
    const take = async n => {
      const doc = await PDFDocument.create();
      const pages = await doc.copyPages(src, Array.from({ length: n }, (_, i) => at + i));
      pages.forEach(p => doc.addPage(p));
      at += n;
      return doc.save();
    };
    const cover = record.cover && { ...record.cover, bytes: await take(record.cover.pages) };
    at += record.tocPages;
    const contents = [];
    for (const c of record.contents) contents.push({ ...c, bytes: await take(c.pages) });
    return { cover, contents, ...record.settings };
  }

  return { build, restore, itemRanges, countPages, formatPageLabel };
})();
