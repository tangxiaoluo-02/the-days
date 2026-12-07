// ── 日記串：書架頁（每個串像一本主題小書）＋ 整頁閱讀某一串 ──

const threadEsc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// 2026/09/17 這種短日期
function threadShortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}
function threadDateRange(info) {
  if (!info.first) return '還沒有日記';
  const a = threadShortDate(info.first), b = threadShortDate(info.last);
  return a === b ? a : `${a} – ${b}`;
}

// 封面圖：載入失敗（例如照片已經被刪掉）就退回自動封面，再不行就不顯示圖
function threadCoverImg(info, className) {
  if (!info.cover) return null;
  const img = document.createElement('img');
  img.className = className;
  img.alt = '';
  img.style.background = 'var(--surface-2)';
  let triedAuto = false;
  const load = id => Drive.getPhotoUrl(id).then(url => { if (url) img.src = url; else fallback(); }).catch(fallback);
  function fallback() {
    if (!triedAuto && info.autoCover && info.autoCover !== info.cover) { triedAuto = true; load(info.autoCover); }
    else img.remove();
  }
  img.addEventListener('error', fallback);
  load(info.cover);
  return img;
}

// ════════════════════════
//  書架頁
// ════════════════════════
const ThreadShelf = (() => {
  const LAYOUT_KEY = 'thedays_thread_layout';
  let layout = localStorage.getItem(LAYOUT_KEY) || 'grid';
  let query  = '';
  let bound  = false;

  function bind() {
    if (bound) return;
    bound = true;
    const input = document.getElementById('threads-search');
    input.addEventListener('input', () => { query = input.value.trim(); render(); });
    document.querySelectorAll('#threads-layout-toggle button').forEach(b => {
      b.addEventListener('click', () => {
        layout = b.dataset.layout;
        localStorage.setItem(LAYOUT_KEY, layout);
        render();
      });
    });
    document.getElementById('threads-new-btn').addEventListener('click', createNew);
  }

  async function createNew() {
    const title = (prompt('新日記串的名稱（例如：民戲大冒險）') || '').trim();
    if (!title) return;
    App.showLoading('建立中…');
    try {
      const thread = await EntryManager.createThread(title);
      App.hideLoading();
      render();
      ThreadPage.open(thread.id);
    } catch (e) {
      App.hideLoading();
      App.toast('建立失敗：' + e.message, 'error');
    }
  }

  function render() {
    bind();
    document.querySelectorAll('#threads-layout-toggle button').forEach(b =>
      b.classList.toggle('active', b.dataset.layout === layout));

    const q = query.toLowerCase();
    const infos = EntryManager.getAllThreads()
      .map(t => EntryManager.getThreadInfo(t.id))
      .filter(Boolean)
      .filter(i => !q || i.thread.title.toLowerCase().includes(q))
      .sort((a, b) => b.sortKey.localeCompare(a.sortKey)); // 最近有寫的串排前面

    const box   = document.getElementById('threads-container');
    const empty = document.getElementById('threads-empty');
    box.innerHTML = '';
    box.className = layout === 'list' ? 'threads-list' : 'threads-grid';

    const total = EntryManager.getAllThreads().length;
    empty.classList.toggle('hidden', infos.length > 0);
    empty.querySelector('p').textContent = total
      ? `找不到名稱含「${query}」的日記串`
      : '還沒有日記串。按「＋ 開新串」，或在任一篇日記裡按「🧵 加入日記串」開始整理吧！';

    for (const info of infos) box.appendChild(layout === 'list' ? listCard(info) : gridCard(info));
  }

  function gridCard(info) {
    const card = document.createElement('button');
    card.className = 'shelf-card' + (info.cover ? ' has-cover' : '');
    const img = threadCoverImg(info, 'shelf-cover');
    if (img) card.appendChild(img);
    const title = document.createElement('div');
    title.className = 'shelf-title';
    title.textContent = info.thread.title;
    card.appendChild(title);
    const count = document.createElement('span');
    count.className = 'shelf-count';
    count.textContent = info.count;
    card.appendChild(count);
    card.addEventListener('click', () => ThreadPage.open(info.thread.id));
    return card;
  }

  function listCard(info) {
    const card = document.createElement('button');
    card.className = 'shelf-row';
    const text = document.createElement('div');
    text.className = 'shelf-row-text';
    text.innerHTML = `<div class="shelf-row-title">${threadEsc(info.thread.title)}</div>
      <div class="shelf-row-date">📅 ${threadEsc(threadDateRange(info))}</div>`;
    card.appendChild(text);
    const img = threadCoverImg(info, 'shelf-row-cover');
    if (img) card.appendChild(img);
    const count = document.createElement('span');
    count.className = 'shelf-count';
    count.textContent = info.count;
    card.appendChild(count);
    card.addEventListener('click', () => ThreadPage.open(info.thread.id));
    return card;
  }

  return { render };
})();

// ════════════════════════
//  整頁閱讀某一串
// ════════════════════════
const ThreadPage = (() => {
  let currentId = null;
  let bound     = false;
  let loadedEntries = [];   // 目前頁面上已載入的完整日記（換封面時列出照片用）
  let renderToken = 0;      // 連續刷新時，只讓最後一次的結果畫上去

  function bind() {
    if (bound) return;
    bound = true;
    document.getElementById('thread-page-back').addEventListener('click', close);
    document.getElementById('thread-page-manage').addEventListener('click', openManage);
    document.getElementById('thread-page-write').addEventListener('click', () => {
      if (currentId) Editor.open(null, { threadId: currentId });
    });
  }

  function isOpen() {
    return !document.getElementById('thread-page').classList.contains('hidden');
  }

  function open(threadId) {
    bind();
    currentId = threadId;
    document.getElementById('thread-page').classList.remove('hidden');
    document.getElementById('thread-page-body').scrollTop = 0;
    render();
  }

  function close() {
    document.getElementById('thread-page').classList.add('hidden');
    currentId = null;
  }

  // 資料變動後（新增/編輯/刪除日記、改名…）重新畫；串已經不存在就自動關掉
  function refresh() {
    if (!isOpen() || !currentId) return;
    if (!EntryManager.getThread(currentId)) { close(); return; }
    render();
  }

  async function render() {
    const info = EntryManager.getThreadInfo(currentId);
    if (!info) { close(); return; }
    const token = ++renderToken;

    document.getElementById('thread-page-title').textContent = `🧵 ${info.thread.title}`;
    document.getElementById('thread-page-sub').textContent = `${threadDateRange(info)}・${info.count} 篇`;

    const coverBox = document.getElementById('thread-page-cover');
    coverBox.innerHTML = '';
    const img = threadCoverImg(info, 'thread-page-cover-img');
    if (img) coverBox.appendChild(img);
    coverBox.classList.toggle('hidden', !img);

    const list = document.getElementById('thread-page-list');
    if (!info.count) {
      list.innerHTML = '<p class="thread-loading">這個串還沒有日記，按上面的「＋ 在這串寫一篇」開始吧！</p>';
      loadedEntries = [];
      return;
    }
    if (!list.children.length || list.querySelector('.thread-loading')) {
      list.innerHTML = '<p class="thread-loading">載入中…</p>';
    }

    const entries = await Promise.all(info.entries.map(s => EntryManager.getEntry(s.id).catch(() => null)));
    if (token !== renderToken) return; // 已經有更新的一次刷新在跑
    loadedEntries = entries.filter(Boolean);
    list.innerHTML = '';
    entries.forEach((entry, i) => list.appendChild(renderItem(info.entries[i], entry, i)));
  }

  function renderItem(summary, entry, i) {
    const item = document.createElement('div');
    item.className = 'thread-item';
    const head = document.createElement('div');
    head.className = 'thread-item-head';
    head.innerHTML = `<span class="thread-item-num">${i + 1}</span><span>${threadEsc(new Date(summary.created_at).toLocaleString('zh-TW', {
      year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Taipei' }))}</span>`;
    const openBtn = document.createElement('button');
    openBtn.className = 'thread-item-open';
    openBtn.textContent = '打開這篇 ›';
    openBtn.addEventListener('click', () => App.viewEntry(summary.id));
    head.appendChild(openBtn);
    item.appendChild(head);

    const body = document.createElement('div');
    body.className = 'markdown-body thread-item-body';
    body.innerHTML = entry ? Editor.renderMarkdown(entry.content || '') : '<p>（載入失敗）</p>';
    item.appendChild(body);

    const thumbs = renderEntryThumbs(summary);
    if (thumbs) {
      thumbs.addEventListener('click', () => App.viewEntry(summary.id));
      item.appendChild(thumbs);
    }

    if (entry?.comments?.length) {
      const c = document.createElement('div');
      c.className = 'thread-item-comments';
      for (const cm of entry.comments) {
        const row = document.createElement('div');
        row.className = 'comment-item';
        row.innerHTML = `<div class="comment-time">💬 ${threadEsc(new Date(cm.created_at).toLocaleString('zh-TW', {
          year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Taipei' }))}</div>
          <div class="markdown-body comment-body">${Editor.renderMarkdown(cm.content || '')}</div>`;
        const media = renderMediaStrip(cm.photos, cm.videos);
        if (media) row.appendChild(media);
        c.appendChild(row);
      }
      item.appendChild(c);
    }
    return item;
  }

  // ── 管理：改名、換封面、刪除串 ──
  function openManage() {
    const info = EntryManager.getThreadInfo(currentId);
    if (!info) return;
    const modal = document.getElementById('thread-manage-modal');
    const input = document.getElementById('thread-manage-title');
    input.value = info.thread.title;

    // 封面選擇：串裡所有照片＋「自動」
    const grid = document.getElementById('thread-manage-covers');
    grid.innerHTML = '';
    const auto = document.createElement('button');
    auto.className = 'cover-option cover-auto' + (!info.thread.cover_photo ? ' selected' : '');
    auto.innerHTML = '<span>自動<br><small>最新一張</small></span>';
    auto.addEventListener('click', () => doAction(auto, () => EntryManager.setThreadCover(currentId, null), '封面改回自動 ✓'));
    grid.appendChild(auto);
    const photos = loadedEntries.flatMap(e => e.photos || []).filter(p => !String(p.drive_file_id).startsWith('_tmp'));
    for (const p of photos) {
      const b = document.createElement('button');
      b.className = 'cover-option' + (info.thread.cover_photo === p.drive_file_id ? ' selected' : '');
      const img = document.createElement('img');
      img.alt = '';
      Drive.getPhotoUrl(p.drive_file_id).then(url => { img.src = url; });
      b.appendChild(img);
      b.addEventListener('click', () => doAction(b, () => EntryManager.setThreadCover(currentId, p.drive_file_id), '封面已更換 ✓'));
      grid.appendChild(b);
    }
    document.getElementById('thread-manage-no-photos').classList.toggle('hidden', photos.length > 0);

    openModal('thread-manage-modal');
  }

  async function doAction(btn, action, okMsg, { closePage = false } = {}) {
    const modal = document.getElementById('thread-manage-modal');
    const controls = modal.querySelectorAll('button, input');
    controls.forEach(c => c.disabled = true);
    btn.classList.add('busy');
    try {
      await action();
      closeModal('thread-manage-modal');
      App.toast(okMsg, 'success');
      if (closePage) close();
      App.refreshCurrentView();
    } catch (e) {
      App.toast('儲存失敗：' + e.message, 'error');
    } finally {
      controls.forEach(c => c.disabled = false);
      btn.classList.remove('busy');
    }
  }

  function bindManage() {
    document.getElementById('thread-manage-rename').addEventListener('click', (ev) => {
      const title = document.getElementById('thread-manage-title').value.trim();
      const cur = EntryManager.getThread(currentId);
      if (!title || !cur || title === cur.title) return;
      doAction(ev.currentTarget, () => EntryManager.renameThread(currentId, title), '已改名 ✓');
    });
    document.getElementById('thread-manage-delete').addEventListener('click', (ev) => {
      const info = EntryManager.getThreadInfo(currentId);
      if (!info) return;
      const msg = info.count
        ? `確定要刪除日記串「${info.thread.title}」嗎？\n\n裡面的 ${info.count} 篇日記都會保留，只是不再屬於這個串。`
        : `確定要刪除日記串「${info.thread.title}」嗎？`;
      if (!confirm(msg)) return;
      doAction(ev.currentTarget, () => EntryManager.deleteThread(currentId), '日記串已刪除', { closePage: true });
    });
  }
  document.addEventListener('DOMContentLoaded', bindManage);

  return { open, close, refresh, isOpen };
})();
