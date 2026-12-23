import * as pdfjs from 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.min.mjs';

const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/';
pdfjs.GlobalWorkerOptions.workerSrc = PDFJS + 'build/pdf.worker.min.mjs';

const $ = id => document.getElementById(id);
const main = document.querySelector('main');
let files = [];      // {id, name, bytes, pages, items: [{id, title, start, end（null は自動）}], task, view, outline, replaced}
let cover = null;    // {name, bytes, pages}
let version = 0;     // 中身を変えるたびに増やす
let built = null;    // プレビューに出ている完成品 {bytes, version}
let busy = true;
let nextId = 1;
let folder = null;   // ドライブの保存先 {id, name}。ページを閉じるまで覚える
let target = null;   // 「同じファイルを更新」の相手 {id, name}
let dest = '';       // 選んでいる保存先。'' は未選択、'root'（マイドライブ直下）、'folder'、'update'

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
const newItem = (title, start, end = null) => ({ id: nextId++, title, start, end });

// ファイル名に含まれる役職から決まる、並びの順（どれも含まなければ 0 で先頭）。
// 大文字はどこにあっても、小文字は前後に英字が続かないときだけ役職とみなす（score や complex を外す）。
// Google フォームが末尾に付ける「 - 提出者の名前」は見ない
const ROLES = ['GM', 'SC', 'SPL', 'APL', 'TPL', 'BPL', 'PL'];
function roleOrder(fileName) {
  const name = baseName(fileName).normalize('NFKC').replace(/ - (?!.* - ).*$/, '');
  return ROLES.findIndex(r => name.includes(r) || new RegExp(`(?<![a-z])${r}(?![a-z])`, 'i').test(name)) + 1;
}

// すでにある PDF の順は変えず、役職の順で後になる最初の PDF の前に入れる
function insertByRole(pdf) {
  const at = files.findIndex(f => roleOrder(f.name) > roleOrder(pdf.name));
  files.splice(at < 0 ? files.length : at, 0, pdf);
}

function addFiles(list) {
  work('PDF を読み込み中…', async () => {
    const errors = [];
    let n = 0;
    for (const file of list) {
      try {
        const pdf = await readPdf(file.name, await readFile(file));
        insertByRole({ ...pdf, id: nextId++, items: [newItem(baseName(file.name), 1)] });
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

// 差し替えで、項目のページがずれうるか（項目が複数あるか、終わりを指定している）
const needsPageCheck = f => f.items.length > 1 || f.items.some(it => it.end != null);

function replaceFile(f, file) {
  work('PDF を読み込み中…', async () => {
    const pdf = await readPdf(file.name, await readFile(file));
    f.task.destroy();
    Object.assign(f, pdf, { replaced: true });
    render(); changed();
    return `「${f.name}」に差し替えました` +
      (needsPageCheck(f) ? '。各項目のページが合っているか確かめてください' : '');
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

function move(from, to) {
  if (to < 0 || to >= files.length) return;
  files.splice(to, 0, ...files.splice(from, 1));
  render(); changed();
}

// 1項目の行の、題名・元のページ・目次の表記の欄。f.items が空なら空欄の行
function itemCells(f, it) {
  if (!it) return [el('span', { className: 'muted' }, '目次に載りません'), el('span'), el('span')];
  const title = el('input', { type: 'text', className: 'title', value: it.title, placeholder: '題名', ariaLabel: '題名', title: it.title });
  title.dataset.key = `${it.id}:title`;
  title.oninput = () => { it.title = title.title = title.value; changed(); };
  const [start, end] = pageInputs(f, it, changed, refresh);
  start.dataset.key = `${it.id}:start`;
  end.dataset.key = `${it.id}:end`;
  return [
    el('span', { className: 'cell' }, title,
      button('×', `${it.id}:del`, () => { f.items.splice(f.items.indexOf(it), 1); render(); changed(); },
        { title: 'この項目を削除', ariaLabel: 'この項目を削除' })),
    el('span', { className: 'cell' }, start, '〜', end,
      button('選ぶ', `${it.id}:pick`, () => openPicker(f, it))),
    el('span', { className: 'label' }),
  ];
}

function fileBox(f, i) {
  const k = name => `${f.id}:${name}`;
  const grip = button(`⠿ ${i + 1}`, k('grip'), null,
    { className: 'grip', title: 'つかんで動かす（選んで上下の矢印キーでも動きます）', ariaLabel: `${i + 1}番目「${f.name}」を動かす` });
  grip.onkeydown = e => {
    const d = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!d) return;
    e.preventDefault();
    move(i, i + d);
  };
  const name = el('span', { className: 'cell', title: f.name },
    el('span', { className: 'name' }, f.name), el('span', {}, `（${f.pages}）`));
  const ops = el('span', { className: 'cell ops' },
    button('差し替え', k('replace'), () => pickFile('replace-input', file => replaceFile(f, file), `「${f.name}」と差し替える PDF を選ぶ`)),
    button('＋項目', k('additem'), () => openPicker(f), { title: 'ページを見ながら項目を足す' }));
  if (f.outline.length) {
    ops.append(button('しおり', k('outline'), () => {
      f.items = f.outline.map(o => newItem(o.title, o.start));
      render(); changed();
    }, { title: 'しおりから項目を入れる' }));
  }
  ops.append(button('外す', k('remove'), () => { f.task.destroy(); files.splice(i, 1); render(); changed(); }, { title: 'PDF を外す' }));

  const box = el('div', { className: 'file' });
  (f.items.length ? f.items : [null]).forEach((it, n) => {
    const [title, pages, label] = itemCells(f, it);
    const line = el('div', { className: 'line' },
      n ? el('span') : grip, title, n ? el('span') : name, pages, label, n ? el('span') : ops);
    if (it) line.dataset.item = it.id;
    box.append(line);
  });
  if (f.replaced && needsPageCheck(f)) {
    box.append(el('div', { className: 'warn' }, '差し替えました。各項目のページが合っているか確かめてください。'));
  }
  return box;
}

function render() {
  const focused = document.activeElement?.dataset.key;
  for (const f of files) f.items.sort((a, b) => a.start - b.start);
  $('files').replaceChildren(...files.length ? files.map(fileBox)
    : [el('p', { className: 'muted' }, 'まだ PDF がありません。「PDF を足す」から選んでください。')]);
  $('files-head').hidden = !files.length;
  $('cover-name').textContent = cover ? `${cover.name}（${cover.pages}ページ）` : 'なし';
  $('cover-clear').disabled = !cover;
  refresh();
  if (focused) focus(focused);
}

function focus(key) {
  document.querySelector(`[data-key="${key}"]`)?.focus();
}

// 1項目の、始まりと終わりの入力欄。onblur は、空にした終わりの欄へ自動の値を戻す
function pageInputs(f, it, oninput, onblur) {
  const start = el('input', { type: 'number', className: 'start', min: 1, max: f.pages, step: 1, value: it.start, ariaLabel: '元の PDF の始まりのページ' });
  start.oninput = () => { it.start = Number(start.value); oninput(); };
  const end = el('input', { type: 'number', className: 'end', min: 1, max: f.pages, step: 1, value: it.end ?? '', ariaLabel: '元の PDF の終わりのページ' });
  end.oninput = () => { it.end = end.value === '' ? null : Number(end.value); oninput(); };
  end.onblur = onblur;
  return [start, end];
}

// 終わりの欄の見た目。自動なら、range（結合後の開始・終了）から元の PDF のページにして見せる
function showEnd(input, f, it, range) {
  input.classList.toggle('auto', it.end == null);
  input.title = it.end == null ? '自動。書き換えると固定、空にすると自動に戻ります' : '空にすると自動に戻ります';
  if (it.end == null && input !== document.activeElement) input.value = badStart(f, it) ? '' : range.end - range.start + it.start;
}

const rangeHelp = (f, it) => badStart(f, it) ? `始まりのページを 1〜${f.pages} の数にしてください`
  : badEnd(f, it) ? `終わりのページを ${it.start}〜${f.pages} の数にしてください` : '';

const badStart = (f, it) => !Number.isInteger(it.start) || it.start < 1 || it.start > f.pages;
const badEnd = (f, it) => it.end != null && (!Number.isInteger(it.end) || it.end < it.start || it.end > f.pages);

// 入力の途中でも崩れないよう、描き直さずに表記と状態だけを更新する
function refresh() {
  const ranges = PdfEngine.itemRanges(files, Number($('number-start').value));
  const bad = [];
  files.forEach((f, i) => f.items.forEach((it, k) => {
    const row = document.querySelector(`[data-item="${it.id}"]`);
    const noStart = badStart(f, it);
    const ng = noStart || badEnd(f, it);
    const { start, end } = ranges[i][k];
    row.classList.toggle('bad', ng);
    const label = row.querySelector('.label');
    label.textContent = noStart ? `始は1〜${f.pages}`
      : ng ? `終は${it.start}〜${f.pages}`
      : PdfEngine.formatPageLabel(start, end);
    label.title = rangeHelp(f, it);
    showEnd(row.querySelector('.end'), f, it, ranges[i][k]);
    if (ng) bad.push(f.name);
  }));
  const problem = bad.length ? `ページの指定が正しくない項目があります（${[...new Set(bad)].join('、')}）。直すまで作れません。`
    : $('number-start').value === '' || !Number.isInteger(Number($('number-start').value)) ? '開始番号を整数で入れてください。'
    : '';
  $('problem').textContent = problem;
  $('preview').disabled = $('save').disabled = !files.length || !!problem;
  $('dest').disabled = !Drive.configured;
  for (const radio of document.getElementsByName('dest')) radio.checked = radio.value === dest;
  $('drive-save').disabled = !Drive.configured || !dest || $('save').disabled;
  $('dest-hint').hidden = !Drive.configured || !!dest;
  $('folder-name').textContent = folder ? folder.name : '未選択';
  $('target-row').hidden = !target;
  $('target-name').textContent = target ? target.name : '';
  $('stale').hidden = !built || built.version === version;
}

// ---------- ページを読んで項目を作る ----------
async function drawPage(view, number, width) {
  const page = await view.getPage(number);
  const viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
  const canvas = el('canvas', { width: Math.ceil(viewport.width), height: Math.ceil(viewport.height) });
  await page.render({ canvas, viewport }).promise;
  return canvas;
}

let picker = null;   // 開いている間の控え {f, items, selected（項目の id）, rows, pages, observer}

function openPicker(f, item) {
  clearPages();
  picker = { f, items: f.items.map(it => ({ ...it })), selected: item?.id ?? null, rows: [], pages: [] };
  $('picker-title').textContent = `「${f.name}」の項目`;
  renderItems();
  $('picker').showModal();
  $('picker-pages').focus();
  showPages(picker).catch(e => { $('picker-pages').textContent = `「${f.name}」のページを表示できません: ${e.message}`; });
}

// 右側。大きさだけ先に並べ、見えている付近のページだけを描く
async function showPages(p) {
  const pages = await Promise.all(Array.from({ length: p.f.pages }, (_, i) => p.f.view.getPage(i + 1)));
  if (picker !== p) return;
  p.observer = new IntersectionObserver(entries => entries.forEach(({ target: sheet, isIntersecting }) => {
    const n = Number(sheet.dataset.page);
    sheet.dataset.near = isIntersecting ? '1' : '';
    if (!isIntersecting) {
      sheet.replaceChildren();
      pages[n - 1].cleanup();
    } else if (!sheet.firstChild) {
      drawPage(p.f.view, n, sheet.clientWidth * devicePixelRatio).then(
        canvas => { if (sheet.dataset.near) sheet.replaceChildren(canvas); },
        e => { sheet.textContent = `このページを表示できません: ${e.message}`; });
    }
  }), { root: $('picker-pages'), rootMargin: '100% 0px' });
  p.pages = pages.map((page, i) => {
    const { width, height } = page.getViewport({ scale: 1 });
    const sheet = el('div', { className: 'sheet' });
    sheet.dataset.page = i + 1;
    sheet.style.aspectRatio = `${width} / ${height}`;
    p.observer.observe(sheet);
    const act = (text, className, onclick) => el('button', { type: 'button', className, onclick }, text);
    return el('section', { className: 'page' },
      el('div', { className: 'bar' },
        el('b', {}, `${i + 1} / ${p.f.pages}ページ`),
        act('ここから新しい項目', 'new-here', () => addItem(i + 1)),
        act('選んだ項目の始まりにする', 'set-start', () => setPage('start', i + 1)),
        act('選んだ項目の終わりにする', 'set-end', () => setPage('end', i + 1))),
      sheet);
  });
  $('picker-pages').replaceChildren(...p.pages);
  markSelected();
  const selected = p.items.find(it => it.id === p.selected);
  if (selected) goToPage(selected.start);
}

function goToPage(n) {
  const page = picker.pages[Math.min(Math.max(Math.trunc(n) || 1, 1), picker.pages.length) - 1];
  if (page) $('picker-pages').scrollTop = page.offsetTop;
}

// 右側で一番広く見えているページ
function visiblePage() {
  const box = $('picker-pages').getBoundingClientRect();
  let best = 1, most = 0;
  picker.pages.forEach((page, i) => {
    const r = page.getBoundingClientRect();
    const shown = Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top);
    if (shown > most) { most = shown; best = i + 1; }
  });
  return best;
}

function select(it, jump) {
  if (picker.selected === it.id && !jump) return;
  picker.selected = it.id;
  markSelected();
  goToPage(it.start);
}

function markSelected() {
  picker.rows.forEach(({ it, row, head }) => {
    row.classList.toggle('selected', it.id === picker.selected);
    head.ariaPressed = it.id === picker.selected;
  });
  const none = !picker.items.some(it => it.id === picker.selected);
  document.querySelectorAll('.set-start, .set-end').forEach(b => { b.disabled = none; });
}

function addItem(page) {
  const it = newItem('', page);
  picker.items.push(it);
  picker.selected = it.id;
  renderItems();
  picker.rows.find(r => r.it === it).title.focus();
}

function setPage(which, page) {
  const it = picker.items.find(x => x.id === picker.selected);
  it[which] = page;
  if (which === 'start' && it.end != null && it.end < page) it.end = null;
  renderItems();
}

// 左側
function renderItems() {
  const p = picker;
  p.items.sort((a, b) => a.start - b.start);
  p.rows = p.items.map((it, n) => {
    const head = el('button', { type: 'button' }, `項目${n + 1}`);
    const del = el('button', { type: 'button', ariaLabel: 'この項目を削除' }, '削除');
    const title = el('input', { type: 'text', className: 'title', value: it.title, placeholder: '題名', ariaLabel: '題名' });
    title.oninput = () => { it.title = title.value; };
    const [start, end] = pageInputs(p.f, it, refreshPicker, refreshPicker);
    const help = el('div', { className: 'err' });
    const row = el('div', { className: 'item' },
      el('div', { className: 'item-head' }, head, del), title,
      el('div', { className: 'cell' }, start, '〜', end, 'ページ'), help);
    row.onfocusin = e => { if (e.target.tagName === 'INPUT') select(it); };
    row.onclick = e => { if (e.target.tagName !== 'INPUT' && e.target !== del) select(it, true); };
    del.onclick = () => { p.items.splice(p.items.indexOf(it), 1); renderItems(); };
    return { it, row, head, title, end, help };
  });
  $('picker-items').replaceChildren(...p.rows.length ? p.rows.map(r => r.row)
    : [el('p', { className: 'muted' }, '項目はまだありません。')]);
  markSelected();
  refreshPicker();
}

function refreshPicker() {
  const { f, items, rows } = picker;
  const [ranges] = PdfEngine.itemRanges([{ pages: f.pages, items }], 1);
  let problem = '';
  rows.forEach(({ it, row, end, help }, i) => {
    showEnd(end, f, it, ranges[items.indexOf(it)]);
    help.textContent = rangeHelp(f, it);
    row.classList.toggle('bad', !!help.textContent);
    problem ||= help.textContent && `項目${i + 1}: ${help.textContent}`;
  });
  $('picker-problem').textContent = problem;
  $('picker-ok').disabled = !!problem;
}

$('picker-add').onclick = () => addItem(visiblePage());
$('picker-ok').onclick = () => {
  const { f, items } = picker;
  const edited = JSON.stringify(items) !== JSON.stringify(f.items);
  $('picker').close();
  if (!edited) return;
  f.items = items;
  render(); changed();
  // 開くのに使った「選ぶ」の項目を消した場合
  if (document.activeElement === document.body) focus(`${f.id}:additem`);
};
$('picker-cancel').onclick = () => $('picker').close();
function clearPages() {
  picker?.observer?.disconnect();
  $('picker-pages').replaceChildren();
}
// close の通知は遅れて届くので、その間に開き直していたら何もしない
$('picker').onclose = () => {
  if ($('picker').open) return;
  clearPages();
  picker = null;
};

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

function pdfName() {
  const name = $('filename').value.trim();
  if (!name) throw new Error('ファイル名を入れてください');
  return /\.pdf$/i.test(name) ? name : name + '.pdf';
}

async function currentBytes() {
  // プレビュー後に変更があれば、作り直して表示もそろえる
  if (built && built.version !== version) await showPreview(await build());
  return (built || await build()).bytes;
}

$('save').onclick = () => {
  render();
  work('作成中…', async () => {
    const name = pdfName();
    const url = URL.createObjectURL(new Blob([await currentBytes()], { type: 'application/pdf' }));
    el('a', { href: url, download: name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return `「${name}」をダウンロードしました`;
  });
};

// ---------- ドライブ ----------
// 失敗の文の頭に、何ができなかったかを付ける
async function doing(what, promise) {
  try {
    return await promise;
  } catch (e) {
    throw new Error(`${what}: ${e.message}`);
  }
}

// 選んだらフォルダの行に切り替える。取り消しや失敗なら、refresh が開く前の選択に戻す
const chooseFolder = () => work('保存先を選んでいます…', async () => {
  try {
    const docs = await doing('保存先を選べません', Drive.pick('保存先のフォルダを選ぶ', { folder: true }));
    if (!docs) return;
    folder = { id: docs[0].id, name: docs[0].name };
    dest = 'folder';
  } finally {
    refresh();
  }
});

function saveToDrive() {
  render();
  work('ドライブに保存中…', async () => {
    $('saved').hidden = true;
    const to = dest;
    const name = to === 'update' ? target.name : pdfName();
    await doing('ドライブに保存できません', Drive.login());
    status('作成中…');
    const bytes = await currentBytes();
    status('ドライブに保存中…');
    const saved = await doing(`ドライブの「${name}」を${to === 'update' ? '更新' : '保存'}できません`,
      Drive.upload(bytes, to === 'update' ? { id: target.id } : { name, parent: to === 'folder' ? folder.id : undefined }));
    target = { id: saved.id, name: saved.name };
    dest = 'update';
    $('saved-link').href = $('saved-link').textContent = saved.webViewLink;
    $('saved').hidden = false;
    refresh();
    return to === 'update' ? `「${saved.name}」を更新しました（リンクは同じです）`
      : `「${saved.name}」を${to === 'root' ? 'マイドライブ直下' : `「${folder.name}」`}に保存しました`;
  });
}

$('drive-save').onclick = saveToDrive;
$('folder-pick').onclick = chooseFolder;
for (const radio of document.getElementsByName('dest')) {
  radio.onchange = () => {
    if (radio.value === 'folder' && !folder) return chooseFolder();
    dest = radio.value;
    refresh();
  };
}
$('account').onclick = () => work('ログイン中…', async () => {
  await Drive.login('select_account');
  return 'ログインしました';
});
$('copy').onclick = () => navigator.clipboard.writeText($('saved-link').href).then(
  () => status('リンクをコピーしました'),
  e => status(`リンクをコピーできません: ${e.message}`, true));

// 選んだ PDF を読んで、手元で選んだときと同じ File にして渡す
async function fromDrive(title, multi, fn) {
  let got;
  await work('ドライブから選んでいます…', async () => {
    const docs = await doing('ドライブから選べません', Drive.pick(title, { multi }));
    if (!docs) return;
    const list = [];
    for (const [i, doc] of docs.entries()) {
      status(`ドライブから読み込み中…（${i + 1}/${docs.length}）`);
      const bytes = await doing(`ドライブの「${doc.name}」を読めません`, Drive.read(doc.id));
      list.push(Object.assign(new File([bytes], doc.name, { type: 'application/pdf' }), { driveId: doc.id }));
    }
    got = list;
  });
  if (got) fn(multi ? got : got[0]);
}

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
        loaded.push({ ...await readPdf(c.name, c.bytes), id: nextId++, items: c.items.map(it => newItem(it.title, it.start, it.end)) });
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
    target = file.driveId ? { id: file.driveId, name: file.name } : null;
    if (target) dest = 'update';
    else if (dest === 'update') dest = '';
    $('saved').hidden = true;
    render(); changed();
    return `「${file.name}」の構成を読み出しました`;
  });
}

// ---------- 入力のつなぎ込み ----------
let onFile = null;
const useDrive = () => $('source-drive').checked;
function pickFile(id, fn, title) {
  if (title && useDrive()) return fromDrive(title, false, fn);
  onFile = fn;
  $(id).value = '';   // 同じファイルをもう一度選んでも change が起きるように
  $(id).click();
}
for (const id of ['replace-input', 'cover-input', 'open-input']) {
  $(id).onchange = () => { if ($(id).files[0]) onFile($(id).files[0]); };
}
$('add').onclick = () => useDrive() ? fromDrive('足す PDF を選ぶ（複数可）', true, addFiles) : pickFile('add-input');
$('add-input').onchange = () => addFiles([...$('add-input').files]);
$('open').onclick = () => pickFile('open-input', openBuilt, '前に作った PDF を選ぶ');
$('cover-pick').onclick = () => pickFile('cover-input', setCover, '表紙の PDF を選ぶ');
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

if (typeof PDFLib === 'undefined' || typeof fontkit === 'undefined' || typeof Sortable === 'undefined') {
  status('PDF 処理の部品を読み込めませんでした。ページを再読み込みしてください', true);
} else {
  busy = false;
  main.inert = false;
  // forceFallback：ブラウザのドラッグ機能を使わないので、ファイルを落として足す操作と混ざらない
  Sortable.create($('files'), {
    handle: '.grip', draggable: '.file', forceFallback: true, fallbackTolerance: 3,
    scrollSensitivity: 80, scrollSpeed: 12,
    onEnd: e => move(e.oldDraggableIndex, e.newDraggableIndex),
  });
  if (!Drive.configured) {
    $('source-local').checked = true;
    $('source-drive').disabled = $('account').disabled = true;
    $('no-drive').hidden = false;
  }
  render();
  status('');
}
