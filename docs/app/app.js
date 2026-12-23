import * as pdfjs from 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.min.mjs';

const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/';
pdfjs.GlobalWorkerOptions.workerSrc = PDFJS + 'build/pdf.worker.min.mjs';

const $ = id => document.getElementById(id);
const main = document.querySelector('main');
let files = [];      // {id, name, bytes, pages, items: [{id, title, start}], task, view, outline, replaced}
let cover = null;    // {name, bytes, pages}
let version = 0;     // 中身を変えるたびに増やす
let built = null;    // プレビューに出ている完成品 {bytes, version}
let busy = true;
let nextId = 1;

function status(msg, err) {
  $('status').textContent = msg;
  $('status').className = err ? 'err' : '';
}

// 時間のかかる操作。終わるまで他の操作を受け付けない
async function work(msg, fn) {
  if (busy) return;
  busy = true; main.inert = true; document.querySelector('header').inert = true;
  status(msg);
  try {
    status(await fn() || '');
  } catch (e) {
    status(e.message, true);
  }
  busy = false; main.inert = false; document.querySelector('header').inert = false;
}

function changed() {
  version++;
  refresh();
}

function openView(bytes) {
  // pdf.js は渡した配列を使えなくするので、複製を渡す
  return pdfjs.getDocument({
    data: bytes.slice(),
    cMapUrl: PDFJS + 'cmaps/',
    standardFontDataUrl: PDFJS + 'standard_fonts/',
    wasmUrl: PDFJS + 'wasm/',
    iccUrl: PDFJS + 'iccs/',
  });
}

async function readPdf(name, bytes) {
  const task = openView(bytes);
  try {
    const view = await task.promise;
    await PdfEngine.countPages(bytes);
    return { name, bytes, pages: view.numPages, task, view, outline: await readOutline(view) };
  } catch (e) {
    task.destroy();
    const why = e.name === 'PasswordException' ? 'パスワードが掛かっています' : e.message;
    throw new Error(`「${name}」を読み込めません: ${why}`);
  }
}

// しおり（内蔵の見出し）を [{title, start}] にする。壊れた行き先は飛ばす
async function readOutline(view) {
  const found = [];
  const walk = async nodes => {
    for (const node of nodes || []) {
      try {
        const dest = typeof node.dest === 'string' ? await view.getDestination(node.dest) : node.dest;
        if (dest) {
          const index = typeof dest[0] === 'number' ? dest[0] : await view.getPageIndex(dest[0]);
          if (index >= 0 && index < view.numPages) found.push({ title: node.title.trim(), start: index + 1 });
        }
      } catch { /* 行き先がページでないしおり */ }
      await walk(node.items);
    }
  };
  await walk(await view.getOutline());
  return found;
}

const baseName = name => name.replace(/\.pdf$/i, '');
const readFile = async file => new Uint8Array(await file.arrayBuffer());
const newItem = (title, start) => ({ id: nextId++, title, start });

function addFiles(list) {
  work('PDF を読み込み中…', async () => {
    const errors = [];
    let n = 0;
    for (const file of list) {
      try {
        const pdf = await readPdf(file.name, await readFile(file));
        files.push({ ...pdf, id: nextId++, items: [newItem(baseName(file.name), 1)] });
        n++;
      } catch (e) {
        errors.push(e.message);
      }
    }
    if (n) { render(); changed(); }
    if (errors.length) throw new Error(errors.join('\n'));
    return `${n}件の PDF を足しました`;
  });
}

function replaceFile(f, file) {
  work('PDF を読み込み中…', async () => {
    const pdf = await readPdf(file.name, await readFile(file));
    f.task.destroy();
    Object.assign(f, pdf, { replaced: true });
    render(); changed();
    return `「${f.name}」に差し替えました` +
      (f.items.length > 1 ? '。項目が複数あるので、開始ページが合っているか確かめてください' : '');
  });
}

function setCover(file) {
  work('表紙を読み込み中…', async () => {
    const pdf = await readPdf(file.name, await readFile(file));
    pdf.task.destroy();
    cover = { name: pdf.name, bytes: pdf.bytes, pages: pdf.pages };
    render(); changed();
  });
}

// ---------- 描画 ----------
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
// key は、描き直した後に同じ場所へフォーカスを戻すための名前
function button(text, key, onclick, props = {}) {
  const b = el('button', { type: 'button', onclick, ...props }, text);
  b.dataset.key = key;
  return b;
}

function move(i, d) {
  [files[i], files[i + d]] = [files[i + d], files[i]];
  render(); changed();
}

function itemRow(f, it) {
  const title = el('input', { type: 'text', className: 'title', value: it.title, placeholder: '題名', ariaLabel: '題名' });
  title.dataset.key = `${it.id}:title`;
  title.oninput = () => { it.title = title.value; changed(); };
  const start = el('input', { type: 'number', min: 1, max: f.pages, step: 1, value: it.start, ariaLabel: '元の PDF の開始ページ' });
  start.dataset.key = `${it.id}:start`;
  start.oninput = () => { it.start = Number(start.value); changed(); };
  const row = el('div', { className: 'row item' },
    title,
    el('label', {}, '開始 ', start, ' ページ目'),
    button('選ぶ', `${it.id}:pick`, () => openPicker(f, it.start, page => { it.start = page; return `${it.id}:pick`; })),
    el('span', { className: 'label' }),
    button('削除', `${it.id}:del`, () => { f.items.splice(f.items.indexOf(it), 1); render(); changed(); }));
  row.dataset.item = it.id;
  return row;
}

function fileBox(f, i) {
  const k = name => `${f.id}:${name}`;
  const box = el('div', { className: 'file' },
    el('div', { className: 'row' },
      el('span', { className: 'name' }, f.name),
      el('span', {}, `${f.pages}ページ`),
      button('差し替え', k('replace'), () => pickFile('replace-input', file => replaceFile(f, file))),
      button('上へ', k('up'), () => move(i, -1), { disabled: i === 0 }),
      button('下へ', k('down'), () => move(i, 1), { disabled: i === files.length - 1 }),
      button('外す', k('remove'), () => { f.task.destroy(); files.splice(i, 1); render(); changed(); })));
  if (f.replaced && f.items.length > 1) {
    box.append(el('div', { className: 'warn' }, '差し替えました。各項目の開始ページが合っているか確かめてください。'));
  }
  box.append(...f.items.map(it => itemRow(f, it)));
  const tools = el('div', { className: 'row item' },
    button('項目を足す', k('additem'), () => openPicker(f, null, page => {
      const it = newItem('', page);
      f.items.push(it);
      return `${it.id}:title`;
    })));
  if (f.outline.length) {
    tools.append(button('しおりから項目を入れる', k('outline'), () => {
      f.items = f.outline.map(o => newItem(o.title, o.start));
      render(); changed();
    }));
  }
  box.append(tools);
  return box;
}

function render() {
  const focused = document.activeElement?.dataset.key;
  for (const f of files) f.items.sort((a, b) => a.start - b.start);
  $('files').replaceChildren(...files.length ? files.map(fileBox)
    : [el('p', { className: 'muted' }, 'まだ PDF がありません。「PDF を足す」から選んでください。')]);
  $('cover-name').textContent = cover ? `${cover.name}（${cover.pages}ページ）` : 'なし';
  $('cover-clear').disabled = !cover;
  refresh();
  if (focused) focus(focused);
}

function focus(key) {
  const find = k => document.querySelector(`[data-key="${k}"]`);
  let target = find(key);
  // 端まで動かして押せなくなったボタンは、反対向きのボタンへ
  if (target?.disabled) target = find(key.replace(/(up|down)$/, d => d === 'up' ? 'down' : 'up'));
  target?.focus();
}

const outOfRange = (f, it) => !Number.isInteger(it.start) || it.start < 1 || it.start > f.pages;

// 入力の途中でも崩れないよう、描き直さずに表記と状態だけを更新する
function refresh() {
  const ranges = PdfEngine.itemRanges(files, Number($('number-start').value));
  const bad = [];
  files.forEach((f, i) => f.items.forEach((it, k) => {
    const row = document.querySelector(`[data-item="${it.id}"]`);
    const ng = outOfRange(f, it);
    row.classList.toggle('bad', ng);
    row.querySelector('.label').textContent = ng ? `1〜${f.pages} にしてください`
      : PdfEngine.formatPageLabel(ranges[i][k].start, ranges[i][k].end);
    if (ng) bad.push(f.name);
  }));
  const problem = bad.length ? `開始ページが PDF の範囲外の項目があります（${[...new Set(bad)].join('、')}）。直すまで作れません。`
    : $('number-start').value === '' || !Number.isInteger(Number($('number-start').value)) ? '開始番号を整数で入れてください。'
    : '';
  $('problem').textContent = problem;
  $('preview').disabled = $('save').disabled = !files.length || !!problem;
  $('stale').hidden = !built || built.version === version;
}

// ---------- ページを選ぶ ----------
let picked = null;   // 選んだページを受け取り、次にフォーカスする場所を返す
let pickerRun = 0;

async function drawPage(view, number, width) {
  const page = await view.getPage(number);
  const viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
  const canvas = el('canvas', { width: Math.ceil(viewport.width), height: Math.ceil(viewport.height) });
  await page.render({ canvas, viewport }).promise;
  return canvas;
}

async function openPicker(f, current, done) {
  const run = ++pickerRun;
  picked = done;
  $('picker-title').textContent = `「${f.name}」の、項目が始まるページを選ぶ`;
  $('picker-number').max = f.pages;
  $('picker-number').value = current ?? '';
  const buttons = Array.from({ length: f.pages }, (_, i) => el('button',
    { type: 'button', className: i + 1 === current ? 'current' : '', onclick: () => choose(i + 1) },
    el('span', {}, `${i + 1}ページ目`)));
  $('thumbs').replaceChildren(...buttons);
  $('picker').showModal();
  (buttons[current - 1] || buttons[0]).focus();
  try {
    for (const [i, b] of buttons.entries()) {
      const canvas = await drawPage(f.view, i + 1, 280);
      if (run !== pickerRun) return;
      b.prepend(canvas);
    }
  } catch (e) {
    if (run === pickerRun) status(`「${f.name}」の縮小画像を出せません: ${e.message}`, true);
  }
}

function choose(page) {
  $('picker').close();
  const key = picked(page);
  render(); changed();
  focus(key);
}

$('picker-form').onsubmit = e => { e.preventDefault(); choose(Number($('picker-number').value)); };
$('picker-cancel').onclick = () => $('picker').close();
$('picker').onclose = () => { pickerRun++; };

// ---------- 確認と保存 ----------
async function build() {
  const { bytes } = await PdfEngine.build({
    cover, contents: files,
    toc: $('toc').checked, heading: $('heading').value || '目　次',
    addNumbers: $('numbers').checked, numberStart: Number($('number-start').value),
  });
  return { bytes, version };
}

async function showPreview(result) {
  const task = openView(result.bytes);
  try {
    const view = await task.promise;
    $('pages').replaceChildren();
    built = null;
    for (let i = 1; i <= view.numPages; i++) {
      status(`プレビューを描いています…（${i}/${view.numPages}）`);
      $('pages').append(await drawPage(view, i, 640 * devicePixelRatio));
    }
    built = result;
    refresh();
    return view.numPages;
  } finally {
    task.destroy();
  }
}

$('preview').onclick = () => {
  render();
  work('作成中…', async () => `プレビューを出しました（全${await showPreview(await build())}ページ）`);
};

$('save').onclick = () => {
  render();
  work('作成中…', async () => {
    let name = $('filename').value.trim();
    if (!name) throw new Error('ファイル名を入れてください');
    if (!/\.pdf$/i.test(name)) name += '.pdf';
    // プレビュー後に変更があれば、作り直して表示もそろえる
    if (built && built.version !== version) await showPreview(await build());
    const { bytes } = built || await build();
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    el('a', { href: url, download: name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return `「${name}」をダウンロードしました`;
  });
};

// ---------- 前に作った PDF を開く ----------
function confirmReplace() {
  if (!files.length && !cover) return Promise.resolve(true);
  return new Promise(resolve => {
    $('confirm').returnValue = '';
    $('confirm').onclose = () => resolve($('confirm').returnValue === 'ok');
    $('confirm').showModal();
  });
}

async function openBuilt(file) {
  if (!await confirmReplace()) return;
  work('前の構成を読み出し中…', async () => {
    let restored, loaded = [];
    try {
      restored = await PdfEngine.restore(await readFile(file), file.name);
      for (const c of restored.contents) {
        loaded.push({ ...await readPdf(c.name, c.bytes), id: nextId++, items: c.items.map(it => newItem(it.title, it.start)) });
      }
    } catch (e) {
      loaded.forEach(f => f.task.destroy());
      throw new Error(`「${file.name}」を開けません: ${e.message}`);
    }
    files.forEach(f => f.task.destroy());
    files = loaded;
    cover = restored.cover;
    $('toc').checked = restored.toc;
    $('heading').value = restored.heading;
    $('numbers').checked = restored.addNumbers;
    $('number-start').value = restored.numberStart;
    $('filename').value = file.name;
    render(); changed();
    return `「${file.name}」の構成を読み出しました`;
  });
}

// ---------- 入力のつなぎ込み ----------
let onFile = null;
function pickFile(id, fn) {
  onFile = fn;
  $(id).value = '';   // 同じファイルをもう一度選んでも change が起きるように
  $(id).click();
}
for (const id of ['replace-input', 'cover-input', 'open-input']) {
  $(id).onchange = () => { if ($(id).files[0]) onFile($(id).files[0]); };
}
$('add').onclick = () => pickFile('add-input');
$('add-input').onchange = () => addFiles([...$('add-input').files]);
$('open').onclick = () => pickFile('open-input', openBuilt);
$('cover-pick').onclick = () => pickFile('cover-input', setCover);
$('cover-clear').onclick = () => { cover = null; render(); changed(); $('cover-pick').focus(); };
for (const id of ['toc', 'heading', 'numbers', 'number-start']) $(id).oninput = changed;

const isFileDrag = e => e.dataTransfer.types.includes('Files');
addEventListener('dragover', e => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  document.body.classList.add('dragging');
});
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
addEventListener('drop', e => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  document.body.classList.remove('dragging');
  if (document.querySelector('dialog[open]')) return;
  addFiles([...e.dataTransfer.files]);
});

if (typeof PDFLib === 'undefined' || typeof fontkit === 'undefined') {
  status('PDF 処理の部品を読み込めませんでした。ページを再読み込みしてください', true);
} else {
  busy = false;
  main.inert = false;
  render();
  status('');
}
