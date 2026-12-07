// ── 日記資料管理模組 ──
const EntryManager = (() => {
  let index = { entries: [], day_moods: {}, threads: {} };   // 快速摘要索引 + 每日心情（跟日記本身脫鉤，key 是 "YYYY-MM-DD"）
                                                             // + 日記串 { threadId -> { id, title, created_at } }
  let fullCache = new Map();     // 完整日記快取 { entryId -> entry }
  let driveIdMap = new Map();    // entryId -> drive file id
  let loadPromise = null;        // 追蹤 load() 進度，讓寫入操作可以安全等它完成再動手

  // ── 初始化：從 Drive 載入索引（重複呼叫只會真的跑一次，避免後面的呼叫把
  //    前面已經寫入的新日記蓋掉——這是殿下能「連線中也能立刻寫」的關鍵）──
  function load() {
    if (loadPromise) return loadPromise; // 已經在跑或跑完了，直接沿用同一份，不要重新抓一次
    loadPromise = (async () => {
      index = await Drive.loadIndex();
      // 確保欄位存在
      if (!Array.isArray(index.entries)) index.entries = [];
      if (!index.day_moods || typeof index.day_moods !== 'object') index.day_moods = {};
      if (!index.threads || typeof index.threads !== 'object') index.threads = {};
      return index;
    })();
    // 失敗的話清掉，讓之後的寫入操作有機會重新嘗試載入
    loadPromise.catch(() => { loadPromise = null; });
    return loadPromise;
  }

  // 確保 index 已經是從雲端載入的最新版本，才動手寫入——
  // 避免「殿下在資料還沒載完時就新增日記」導致稍後 load() 完成時把剛寫的東西覆蓋掉
  async function ensureLoaded() {
    await load();
  }

  // ── 索引寫入：一律「重新抓最新→套用這次的變更→存回去」，絕不直接拿本機這份蓋過去 ──
  // 背景：殿下常常同時開好幾個分頁/裝置（手機捷徑一個、瀏覽器一個、電腦一個），每個分頁
  // 自己記憶體裡都保留一份完整的 index.entries。如果直接拿「本機這份」整包存回 Drive，
  // 只要有任一分頁是比較久以前打開的、沒看到其他分頁後來新增/修改的日記，一存檔就會把
  // 那些日記從索引裡蓋掉——這是殿下回報「日記整篇消失」的真正根因。
  // 改成每次要寫索引，都先重新向 Drive 讀一次「現在真正最新」的版本，只把這個分頁這次
  // 自己要做的變更（mutator 回呼）套進最新版本，再存回去，這樣不同分頁的變更才能疊加、
  // 不會互相蓋掉對方。寫完也把本機 index 同步成這份最新結果，讓這個分頁接下來看到的畫面
  // 也是正確的（順便撿到其他分頁這段時間新增的內容）。
  // 已知殘存風險：如果兩個分頁在「幾乎同一瞬間」（重新讀取到真正寫入之間，通常是幾百毫秒）
  // 都在存檔，還是有極小機率其中一個會蓋掉另一個——但這已經把原本「分頁開好幾小時都可能
  // 蓋掉」的常見情況，縮小成「兩個分頁在同一秒內搶著存檔」這種極端少見的情況。
  async function patchIndexOnDrive(mutator) {
    const fresh = await Drive.loadIndex();
    if (!Array.isArray(fresh.entries)) fresh.entries = [];
    if (!fresh.day_moods || typeof fresh.day_moods !== 'object') fresh.day_moods = {};
    if (!fresh.threads || typeof fresh.threads !== 'object') fresh.threads = {};

    mutator(fresh);
    fresh.entries.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

    await Drive.saveIndex(fresh);
    index = fresh; // 本機也同步成最新結果
    return fresh;
  }

  // 把一篇日記的最新摘要套進索引（找得到就取代，找不到就新增，兩種情境通用）
  function upsertSummaryInto(freshIndex, entry, driveId) {
    upsertRawSummaryInto(freshIndex, makeSummary(entry, driveId));
  }

  // 跟上面同一套邏輯，差別是直接吃「已經算好的摘要物件」而不是完整 entry
  // （匯入批次結尾用得到——本機清單裡已經有算好的摘要，不需要重算）
  function upsertRawSummaryInto(freshIndex, summary) {
    const idx = freshIndex.entries.findIndex(e => e.id === summary.id);
    if (idx >= 0) freshIndex.entries[idx] = summary;
    else freshIndex.entries.push(summary);
  }

  // ── 生成 UUID ──
  function uuid() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  // ── 從內容提取純文字（去 Markdown，保留換行）──
  function plainText(md) {
    return md
      .replace(/#{1,6}\s+/g, '')          // 移除標題 #
      .replace(/\*\*(.+?)\*\*/g, '$1')    // 移除粗體
      .replace(/\*(.+?)\*/g, '$1')        // 移除斜體
      .replace(/`(.+?)`/g, '$1')          // 移除行內程式碼
      .replace(/!?\[(.*?)\]\([^)]*\)/g, '$1') // 移除連結/圖片語法，保留文字（.*? 才吃得到空白alt文字 ![]()）
      .replace(/^>\s+/gm, '')             // 移除引用符號
      .replace(/<[^>]+>/g, '')            // 移除 HTML 標籤
      .replace(/\r\n/g, '\n')             // 統一換行符
      .trim();
  }

  // ── 擷取預覽文字 ──
  function makePreview(content) {
    return plainText(content).slice(0, 120);
  }

  // ── 產生「保留基本 markdown 格式」的預覽 HTML（標題／粗體／斜體／行內程式碼），
  //    給卡片列表用，比純文字的 preview 更貼近點開全文看到的樣子。
  //    逐行、逐字掃描直接輸出安全的 HTML（每個字元都先跳脫），不是拿 .preview 那份已經去除
  //    markdown 語法的純文字來加工——因為語法符號在那一步就已經被拿掉，事後無法還原格式。
  //    字數上限比照 makePreview 一樣抓「使用者看得到的文字」120 字（markdown 語法符號不算），
  //    截斷發生在語法標記中間時，直接收尾不留下破損的 HTML。
  function makePreviewHtml(content) {
    const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const BUDGET = 120;
    let budget = BUDGET;
    let out = '';
    // 目前有沒有一層文字顏色的 <span> 包著（殿下用文字顏色工具上色的段落，存起來是
    // <span style="color:...">，不是普通 markdown 語法，要另外偵測才能在預覽裡保留顏色）
    let colorOpen = false;

    const lines = content.replace(/\r\n/g, '\n').split('\n');
    for (let li = 0; li < lines.length && budget > 0; li++) {
      if (li > 0) out += '\n';

      let line = lines[li].replace(/^>\s+/, ''); // 引用符號
      const headingMatch = line.match(/^#{1,6}\s+(.+)$/);
      if (headingMatch) line = headingMatch[1];

      let lineOut = '';
      let i = 0;
      while (i < line.length && budget > 0) {
        const rest = line.slice(i);
        let m;
        if ((m = rest.match(/^\*\*(.+?)\*\*/))) {
          const take = m[1].slice(0, budget);
          lineOut += `<strong>${esc(take)}</strong>`;
          budget -= take.length;
        } else if ((m = rest.match(/^\*(.+?)\*/))) {
          const take = m[1].slice(0, budget);
          lineOut += `<em>${esc(take)}</em>`;
          budget -= take.length;
        } else if ((m = rest.match(/^`(.+?)`/))) {
          const take = m[1].slice(0, budget);
          lineOut += `<code>${esc(take)}</code>`;
          budget -= take.length;
        } else if ((m = rest.match(/^!?\[(.*?)\]\([^)]*\)/))) {
          const take = m[1].slice(0, budget);
          lineOut += esc(take);
          budget -= take.length;
        } else if ((m = rest.match(/^<span[^>]*\bstyle\s*=\s*"([^"]*)"[^>]*>/i))) {
          // 只認顏色相關的 span，顏色值限定安全字元（不含引號/分號/角括號），
          // 避免把使用者內文裡任意的 style 屬性原封不動塞進 innerHTML
          const colorMatch = m[1].match(/color\s*:\s*([#a-zA-Z0-9(),.%\s]+)/i);
          if (colorMatch) {
            lineOut += `<span style="color:${colorMatch[1].trim()}">`;
            colorOpen = true;
          }
        } else if (colorOpen && (m = rest.match(/^<\/span>/i))) {
          lineOut += '</span>';
          colorOpen = false;
        } else if ((m = rest.match(/^<[^>]+>/))) {
          // 其他 HTML 標籤整個跳過，不計入字數預算
        } else {
          lineOut += esc(line[i]);
          budget -= 1;
          i += 1;
          continue;
        }
        i += m[0].length;
      }

      out += headingMatch ? `<strong>${lineOut}</strong>` : lineOut;
    }

    if (colorOpen) out += '</span>'; // 顏色標籤被截斷／行尾還沒關閉時，補上收尾避免破損 HTML

    out = out.trim();
    if (budget <= 0) out += '…';
    return out;
  }

  // ── 計算字數 ──
  function wordCount(content) {
    return plainText(content).replace(/\s+/g, '').length;
  }

  // ── 檢測超連結 ──
  function hasLinks(content) {
    return /https?:\/\/[^\s)>"]+/.test(content);
  }

  // ── 建立新日記（立即回應 + 背景上傳）──
  async function create(data) {
    await ensureLoaded(); // 確保雲端索引已經載入完成，才動手寫，避免被稍後才完成的 load() 蓋掉
    const id  = uuid();
    const now = data.datetime || toLocalISOString(new Date());
    const photoFiles = data.photoFiles || [];
    const videoFiles = data.videoFiles || [];

    // 為每張照片產生臨時 ID，blob URL 存入快取讓 UI 立即顯示
    const photos = photoFiles.map((file, i) => {
      const tempId  = `_tmp_${id}_${i}`;
      const blobUrl = URL.createObjectURL(file);
      Drive.registerBlobUrl(tempId, blobUrl);
      return { drive_file_id: tempId, filename: file.name, taken_at: file._exifTime || null };
    });
    // 影片跟照片同一套「臨時ID+blob URL立即顯示」邏輯
    const videos = videoFiles.map((file, i) => {
      const tempId  = `_tmpv_${id}_${i}`;
      const blobUrl = URL.createObjectURL(file);
      Drive.registerBlobUrl(tempId, blobUrl);
      return { drive_file_id: tempId, filename: file.name };
    });

    const entry = {
      id, created_at: now, updated_at: now,
      content:   data.content  || '',
      photos,
      videos,
      tags:      data.tags     || [],
      has_links: hasLinks(data.content || ''),
      has_photos: photos.length > 0,
      has_videos: videos.length > 0,
      weather:   data.weather  || null,
      location:  data.location || null,
      word_count: wordCount(data.content || ''),
    };
    // 從日記串頁按「在這串寫一篇」新增的，直接放進那個串
    if (data.thread_id) entry.thread_id = data.thread_id;

    // ① 立即更新本機，讓 UI 馬上刷新
    fullCache.set(id, entry);
    index.entries.unshift(makeSummary(entry, null));
    // 補記過去日期時，不能只塞在最前面，要照日記時間重新排序
    index.entries.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

    // ② 背景上傳（不等待）
    const syncPromise = _uploadInBackground(id, entry, photoFiles, videoFiles);
    syncPromise.catch(e => {
      console.error('背景同步失敗', e);
      App.toast('雲端同步失敗，請稍後重試', 'error');
    });

    // 讓呼叫端（編輯器的草稿機制）也能知道背景真正存到雲端有沒有成功，
    // 不是只看這個函式本身有沒有回傳就以為已經存好了
    entry._syncPromise = syncPromise;
    return entry;
  }

  // ── 背景上傳：文字與照片/影片各自獨立，互不影響 ──
  async function _uploadInBackground(id, entry, photoFiles, videoFiles) {

    // ▶ 任務 A：快速存文字（獨立執行，失敗不影響任務 B）
    _saveTextOnly(id, entry).catch(e =>
      console.warn('[背景] 文字預存失敗（不影響照片上傳）:', e)
    );

    // ▶ 任務 B：上傳照片／影片 → 存完整 entry → 更新索引
    if (photoFiles.length === 0 && videoFiles.length === 0) {
      // 沒有照片影片，等任務 A 完成後就好——這裡刻意不要自己 try/catch 吞掉失敗，
      // 讓錯誤往外拋，外層呼叫端（create/update 的 syncPromise）才能正確知道
      // 這次到底有沒有真的存到雲端，不然殿下編輯器裡的草稿機制會誤判成功
      await _saveTextOnly(id, entry);
      App.toast('已同步到雲端 ✓', 'success');
      return;
    }

    // 上傳每張照片
    const photos = [];
    for (let i = 0; i < photoFiles.length; i++) {
      const file      = photoFiles[i];
      const tempId    = `_tmp_${id}_${i}`;
      const yearMonth = entry.created_at.slice(0, 7);
      const driveId   = await Drive.uploadPhoto(file, yearMonth);
      Drive.renameBlobUrl(tempId, driveId);
      photos.push({
        drive_file_id: driveId,
        filename: file.name,
        taken_at: file._exifTime || null,
      });
    }

    // 上傳每支影片（不壓縮，原檔上傳）
    const videos = [];
    for (let i = 0; i < videoFiles.length; i++) {
      const file      = videoFiles[i];
      const tempId    = `_tmpv_${id}_${i}`;
      const yearMonth = entry.created_at.slice(0, 7);
      const driveId   = await Drive.uploadVideo(file, yearMonth);
      Drive.renameBlobUrl(tempId, driveId);
      videos.push({ drive_file_id: driveId, filename: file.name });
    }

    // 存完整 entry（含照片/影片真實 ID）
    const updated     = { ...entry, photos, videos };
    const fileDriveId = await Drive.saveEntry(updated);
    driveIdMap.set(id, fileDriveId);
    fullCache.set(id, updated);

    // 更新索引（重新抓最新版本再套用，避免蓋掉其他分頁這段時間的變更）
    await patchIndexOnDrive(fresh => upsertSummaryInto(fresh, updated, fileDriveId));

    App.toast('已同步到雲端 ✓', 'success');
    App.refreshCurrentView();
  }

  // 只存文字（不含照片/影片），讓重整頁面時至少文字不遺失
  async function _saveTextOnly(id, entry) {
    const textEntry   = { ...entry, photos: [], videos: [], has_photos: false, has_videos: false };
    const fileDriveId = await Drive.saveEntry(textEntry);
    driveIdMap.set(id, fileDriveId);
    await patchIndexOnDrive(fresh => upsertSummaryInto(fresh, textEntry, fileDriveId));
  }

  // ── 更新日記（立即回應 + 背景上傳，跟 create 同一套邏輯）──
  async function update(id, data) {
    await ensureLoaded();
    const summary = index.entries.find(e => e.id === id);
    if (!summary) throw new Error('Entry not found');

    // 一律重新向 Drive 抓最新版本再開始改，不信任本機快取——避免拿「這個分頁自己記得的
    // 舊版本」當底去改，把這段期間在其他分頁/裝置新增的內容（文字、照片、影片）蓋掉。
    // 這是解決「同時開好幾個分頁，內容莫名消失」問題的關鍵一步。
    let entry;
    if (summary.drive_file_id) {
      entry = await Drive.loadEntry(summary.drive_file_id);
      fullCache.set(id, entry);
    } else {
      // 極少數情況：日記還在背景同步中（剛新增、還沒真的存到 Drive），沒有「更新版本」
      // 可以抓，只能先用本機這份樂觀更新的內容
      entry = fullCache.get(id);
      if (!entry) throw new Error('日記還在同步中，請稍後再試');
    }

    // 保留使用者沒刪除的舊照片（已經有真實 drive_file_id，不需要重傳）
    const keepIds = new Set(data.keepPhotoIds || entry.photos.map(p => p.drive_file_id));
    const keptOldPhotos = entry.photos.filter(p => keepIds.has(p.drive_file_id));

    // 影片同一套保留邏輯（新上傳的一律保留，只有 keepVideoIds 才拿來篩選舊的）
    const keepVideoIds = new Set(data.keepVideoIds || (entry.videos || []).map(v => v.drive_file_id));
    const keptOldVideos = (entry.videos || []).filter(v => keepVideoIds.has(v.drive_file_id));

    // 新照片：先給臨時 ID + blob URL，讓 UI 立刻看得到，不等真正上傳完成
    const newPhotoFiles = data.newPhotoFiles || [];
    const tempIds = [];
    const tempPhotos = newPhotoFiles.map((file, i) => {
      const tempId = `_tmp_${id}_edit_${Date.now()}_${i}`;
      tempIds.push(tempId);
      const blobUrl = URL.createObjectURL(file);
      Drive.registerBlobUrl(tempId, blobUrl);
      return { drive_file_id: tempId, filename: file.name, taken_at: file._exifTime || null };
    });

    // 新影片，同一套臨時 ID 邏輯
    const newVideoFiles = data.newVideoFiles || [];
    const tempVideoIds = [];
    const tempVideos = newVideoFiles.map((file, i) => {
      const tempId = `_tmpv_${id}_edit_${Date.now()}_${i}`;
      tempVideoIds.push(tempId);
      const blobUrl = URL.createObjectURL(file);
      Drive.registerBlobUrl(tempId, blobUrl);
      return { drive_file_id: tempId, filename: file.name };
    });

    const updated = {
      ...entry,
      updated_at:  new Date().toISOString(),
      content:     data.content ?? entry.content,
      tags:        data.tags    ?? entry.tags,
      photos:      [...keptOldPhotos, ...tempPhotos],
      videos:      [...keptOldVideos, ...tempVideos],
      has_links:   hasLinks(data.content ?? entry.content),
      has_photos:  (keptOldPhotos.length + tempPhotos.length) > 0,
      has_videos:  (keptOldVideos.length + tempVideos.length) > 0,
      weather:     data.weather  ?? entry.weather,
      location:    data.location ?? entry.location,
      word_count:  wordCount(data.content ?? entry.content),
      created_at:  data.datetime ?? entry.created_at,
    };

    const driveId = driveIdMap.get(id) || index.entries.find(e => e.id === id)?.drive_file_id;

    // ① 立即更新本機，讓 UI 馬上刷新
    fullCache.set(id, updated);
    const idx = index.entries.findIndex(e => e.id === id);
    if (idx >= 0) index.entries[idx] = makeSummary(updated, driveId);
    index.entries.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

    // ② 背景上傳新照片/影片、存回 Drive（不等待）
    const syncPromise = _updateInBackground(id, updated, newPhotoFiles, tempIds, keptOldPhotos, newVideoFiles, tempVideoIds, keptOldVideos, entry.created_at, driveId);
    syncPromise.catch(e => {
      console.error('背景同步失敗', e);
      App.toast('雲端同步失敗，請稍後重試', 'error');
    });

    // 讓呼叫端（編輯器的草稿機制）也能知道背景真正存到雲端有沒有成功
    updated._syncPromise = syncPromise;
    return updated;
  }

  async function _updateInBackground(id, optimisticEntry, newPhotoFiles, tempIds, keptOldPhotos, newVideoFiles, tempVideoIds, keptOldVideos, entryCreatedAt, driveId) {
    let finalPhotos = keptOldPhotos;

    if (newPhotoFiles.length > 0) {
      const uploaded = [];
      for (let i = 0; i < newPhotoFiles.length; i++) {
        const file      = newPhotoFiles[i];
        const yearMonth = entryCreatedAt.slice(0, 7);
        const realDriveId = await Drive.uploadPhoto(file, yearMonth);
        Drive.renameBlobUrl(tempIds[i], realDriveId);
        uploaded.push({
          drive_file_id: realDriveId,
          filename: file.name,
          taken_at: file._exifTime || null,
        });
      }
      finalPhotos = [...keptOldPhotos, ...uploaded];
    }

    let finalVideos = keptOldVideos;

    if (newVideoFiles.length > 0) {
      const uploaded = [];
      for (let i = 0; i < newVideoFiles.length; i++) {
        const file      = newVideoFiles[i];
        const yearMonth = entryCreatedAt.slice(0, 7);
        const realDriveId = await Drive.uploadVideo(file, yearMonth);
        Drive.renameBlobUrl(tempVideoIds[i], realDriveId);
        uploaded.push({ drive_file_id: realDriveId, filename: file.name });
      }
      finalVideos = [...keptOldVideos, ...uploaded];
    }

    const finalEntry = {
      ...optimisticEntry,
      photos: finalPhotos, videos: finalVideos,
      has_photos: finalPhotos.length > 0, has_videos: finalVideos.length > 0,
    };
    await Drive.saveEntry(finalEntry);
    fullCache.set(id, finalEntry);

    await patchIndexOnDrive(fresh => upsertSummaryInto(fresh, finalEntry, driveId));

    App.toast('已同步到雲端 ✓', 'success');
    App.refreshCurrentView();
  }

  // ── 刪除日記（移到回收桶） ──
  async function remove(id) {
    // 用最新版本移進回收桶，避免萬一之後要復原，復原到的是舊版內容
    const entry = await getEntryFresh(id);
    const summary = index.entries.find(e => e.id === id);
    const driveId = summary?.drive_file_id;

    await Drive.moveToTrash(entry, driveId);

    await patchIndexOnDrive(fresh => {
      fresh.entries = fresh.entries.filter(e => e.id !== id);
    });
    fullCache.delete(id);
    driveIdMap.delete(id);
  }

  // ── 合併標籤：把所有貼著 sourceId 這個標籤的日記，改貼成 targetId ──
  // 用在「匯入 Day One 之後發現同一件事有兩個標籤（例如『家人』跟『家庭』）」
  // 這種情境，殿下自己決定合併方向、要留哪一個標籤（由呼叫端的 TagManager
  // 決定合併完要不要刪掉 sourceId 這個標籤）。回傳實際改到的日記篇數。
  async function mergeTag(sourceId, targetId) {
    await ensureLoaded();
    if (sourceId === targetId) return 0;
    const affected = index.entries.filter(e => e.tags?.includes(sourceId));
    let count = 0;
    for (const summary of affected) {
      try {
        const entry = await getEntryFresh(summary.id);
        const newTags = [...new Set((entry.tags || []).map(t => t === sourceId ? targetId : t))];
        const updated = { ...entry, tags: newTags, updated_at: new Date().toISOString() };
        await Drive.saveEntry(updated);
        fullCache.set(summary.id, updated);
        await patchIndexOnDrive(fresh => upsertSummaryInto(fresh, updated, summary.drive_file_id));
        count++;
      } catch (e) {
        console.error('[合併標籤] 單篇失敗，略過繼續:', summary.id, e);
      }
    }
    return count;
  }

  // ── 取得完整日記（一般用途：檢視、複製匯出等，可接受些微過時以換取速度）──
  async function getEntry(id) {
    if (fullCache.has(id)) return fullCache.get(id);
    await ensureLoaded();
    const summary = index.entries.find(e => e.id === id);
    if (!summary) throw new Error('Entry not found');
    if (!summary.drive_file_id) throw new Error('日記還在同步中，請稍後再試');
    const entry = await Drive.loadEntry(summary.drive_file_id);
    fullCache.set(id, entry);
    return entry;
  }

  // ── 取得完整日記（編輯用途：一律重新向 Drive 抓最新版本，不信任本機快取）──
  // 用在「即將修改這篇日記」的場合（開啟編輯器、快速編輯標籤等），確保是拿最新內容當底，
  // 不會因為分頁裡舊的快取資料，把其他分頁/裝置這段時間新增的內容蓋掉。
  async function getEntryFresh(id) {
    await ensureLoaded();
    const summary = index.entries.find(e => e.id === id);
    if (!summary) throw new Error('Entry not found');
    if (!summary.drive_file_id) {
      // 極少數情況：日記還在背景同步中，沒有「更新版本」可以抓，只能先用本機這份
      const cached = fullCache.get(id);
      if (cached) return cached;
      throw new Error('日記還在同步中，請稍後再試');
    }
    const entry = await Drive.loadEntry(summary.drive_file_id);
    fullCache.set(id, entry); // 順便更新快取，讓之後的 getEntry() 也拿到新的
    return entry;
  }

  // ── 取得索引摘要（所有） ──
  function getIndex() {
    return index.entries;
  }

  // ── 建立摘要物件 ──
  function makeSummary(entry, driveId) {
    return {
      id: entry.id,
      created_at: entry.created_at,
      updated_at: entry.updated_at,
      preview: makePreview(entry.content),
      preview_html: makePreviewHtml(entry.content),
      has_photos: entry.has_photos,
      has_videos: entry.has_videos || false,
      has_links:  entry.has_links,
      tags:       entry.tags,
      word_count: entry.word_count,
      weather:    entry.weather,
      location:   entry.location,
      first_photo: entry.photos[0]?.drive_file_id || null,
      photo_ids:  entry.photos.slice(0, 3).map(p => p.drive_file_id),
      thread_id:  entry.thread_id || null,
      comment_count: (entry.comments || []).length,
      // 評論的純文字（截短），讓搜尋也找得到評論裡的字
      comments_text: (entry.comments || []).map(c => plainText(c.content || '')).join(' ').slice(0, 300),
      drive_file_id: driveId,
    };
  }

  // ════════════════════════
  //  評論 ＆ 日記串
  // ════════════════════════
  // 這兩個功能的存檔「不走樂觀更新」：一律等雲端真的存好才回傳，失敗就丟錯誤讓畫面保留
  // 殿下打的字（評論輸入框就是唯一的備份，不能提早清掉）。
  // 每次都重新抓 Drive 最新版本再改，跟 update() 同一套原則，不會蓋掉其他分頁的變更。
  async function _modifyEntry(id, fn) {
    await ensureLoaded();
    const summary = index.entries.find(e => e.id === id);
    if (!summary) throw new Error('找不到這篇日記');
    if (!summary.drive_file_id) throw new Error('日記還在同步中，請稍後再試');
    const entry   = await Drive.loadEntry(summary.drive_file_id);
    const updated = fn({ ...entry, comments: [...(entry.comments || [])] });
    await Drive.saveEntry(updated);
    fullCache.set(id, updated);
    await patchIndexOnDrive(fresh => upsertSummaryInto(fresh, updated, summary.drive_file_id));
    return updated;
  }

  // ── 評論：新增 ──
  // media = { photos:[{drive_file_id,...}], videos:[...] }：呼叫端要先把檔案上傳好（已經有真的 Drive ID）
  async function addComment(entryId, content, media = {}) {
    const now = toLocalISOString(new Date());
    return _modifyEntry(entryId, entry => {
      const c = { id: uuid(), content, created_at: now, updated_at: now };
      if (media.photos?.length) c.photos = media.photos;
      if (media.videos?.length) c.videos = media.videos;
      entry.comments.push(c);
      return entry;
    });
  }

  // ── 評論：修改 ──
  // media 沒給 → 附件維持原樣；有給 → 用新的清單取代（刪掉的就不在清單裡）
  async function updateComment(entryId, commentId, content, media) {
    return _modifyEntry(entryId, entry => {
      const c = entry.comments.find(c => c.id === commentId);
      if (!c) throw new Error('這則評論已經不存在（可能在別的裝置刪掉了）');
      entry.comments = entry.comments.map(x => {
        if (x.id !== commentId) return x;
        const next = { ...x, content, updated_at: toLocalISOString(new Date()) };
        if (media) {
          delete next.photos; delete next.videos;
          if (media.photos?.length) next.photos = media.photos;
          if (media.videos?.length) next.videos = media.videos;
        }
        return next;
      });
      return entry;
    });
  }

  // ── 評論：刪除 ──
  async function deleteComment(entryId, commentId) {
    return _modifyEntry(entryId, entry => {
      entry.comments = entry.comments.filter(c => c.id !== commentId);
      return entry;
    });
  }

  // ── 日記串：查詢 ──
  function getThread(threadId) {
    return (threadId && index.threads[threadId]) || null;
  }
  function getAllThreads() {
    return Object.values(index.threads);
  }
  // 某個串底下的所有日記摘要（由舊到新）
  function getThreadEntries(threadId) {
    if (!threadId) return [];
    return index.entries
      .filter(e => e.thread_id === threadId)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  // ── 日記串：開新串（只建立串本身，之後再用 setEntryThread 把日記放進去）──
  async function createThread(title) {
    await ensureLoaded();
    const thread = { id: 'th_' + uuid(), title: title.trim(), created_at: toLocalISOString(new Date()) };
    await patchIndexOnDrive(fresh => { fresh.threads[thread.id] = thread; });
    return thread;
  }

  // ── 日記串：改名 ──
  async function renameThread(threadId, title) {
    await ensureLoaded();
    await patchIndexOnDrive(fresh => {
      if (fresh.threads[threadId]) fresh.threads[threadId] = { ...fresh.threads[threadId], title: title.trim() };
    });
  }

  // ── 日記串：書架用的整理資訊（篇數、日期範圍、封面）──
  // 封面：殿下手動指定的優先；沒指定就用串裡「最新一篇有照片的日記」的第一張
  function getThreadInfo(threadId) {
    const thread  = getThread(threadId);
    if (!thread) return null;
    const entries = getThreadEntries(threadId);
    const first   = entries[0]?.created_at || null;
    const last    = entries[entries.length - 1]?.created_at || null;
    let autoCover = null;
    for (let i = entries.length - 1; i >= 0 && !autoCover; i--) {
      autoCover = entries[i].first_photo || entries[i].photo_ids?.[0] || null;
    }
    return { thread, entries, first, last, count: entries.length,
             cover: thread.cover_photo || autoCover, autoCover,
             sortKey: last || thread.created_at };
  }

  // ── 日記串：指定封面（photoId 給 null = 改回自動）──
  async function setThreadCover(threadId, photoId) {
    await ensureLoaded();
    await patchIndexOnDrive(fresh => {
      const t = fresh.threads[threadId];
      if (!t) return;
      if (photoId) fresh.threads[threadId] = { ...t, cover_photo: photoId };
      else { const { cover_photo, ...rest } = t; fresh.threads[threadId] = rest; }
    });
  }

  // ── 日記串：刪除整個串（日記本身都保留，只是不再屬於這個串）──
  // 一篇一篇移出，中途失敗就停下來丟錯誤；已經移出的不會回不去，再按一次可以接著做完
  async function deleteThread(threadId) {
    await ensureLoaded();
    for (const s of getThreadEntries(threadId)) {
      await _modifyEntry(s.id, entry => { delete entry.thread_id; return entry; });
    }
    await patchIndexOnDrive(fresh => { delete fresh.threads[threadId]; });
  }

  // ── 日記串：把一篇日記放進某個串（threadId 給 null = 移出串）──
  // 移出後如果那個串已經一篇都不剩，串本身也一起刪掉，不留空串。
  async function setEntryThread(entryId, threadId) {
    let oldThreadId = null;
    const updated = await _modifyEntry(entryId, entry => {
      oldThreadId = entry.thread_id || null;
      if (threadId) entry.thread_id = threadId; else delete entry.thread_id;
      return entry;
    });
    if (oldThreadId && oldThreadId !== threadId) {
      await patchIndexOnDrive(fresh => {
        if (!fresh.entries.some(e => e.thread_id === oldThreadId)) delete fresh.threads[oldThreadId];
      });
    }
    return updated;
  }

  // ── 從回收桶回復：用跟其他寫入一樣的「先抓最新再套用」，並產生完整摘要 ──
  // （原本是直接拿本機清單整包存回 Drive，會把每日心情、日記串一起洗掉）
  async function restoreFromTrash(trashEntry) {
    await ensureLoaded();
    const { entry, driveId } = await Drive.restoreFromTrash(trashEntry);
    fullCache.set(entry.id, entry);
    await patchIndexOnDrive(fresh => upsertSummaryInto(fresh, entry, driveId));
    return entry;
  }

  // ── 每日心情（跟日記脫鉤，殿下在月曆頁手動記錄「這天整體感覺如何」）──
  function getDayMood(dateStr) {
    return index.day_moods[dateStr] || null;
  }

  function getAllDayMoods() {
    return index.day_moods;
  }

  async function setDayMood(dateStr, moodId) {
    await ensureLoaded();
    // ① 立即更新本機，讓 UI 馬上反映（跟新增/編輯日記同一套「立即顯示、背景同步」原則，
    //    避免像之前那樣要等兩次網路來回才有反應，讓殿下誤以為沒點到而連點好幾次）
    if (moodId) index.day_moods[dateStr] = moodId;
    else delete index.day_moods[dateStr];

    // ② 背景安全寫回 Drive（不等待）——沿用 patchIndexOnDrive 的「先抓最新再套用」邏輯，
    //    不會因為改成樂觀更新就重新引入蓋掉其他分頁資料的風險
    _saveDayMoodInBackground(dateStr, moodId).catch(e => {
      console.error('[打卡心情] 背景同步失敗:', e);
      App.toast('心情同步失敗，請稍後重試', 'error');
    });
  }

  async function _saveDayMoodInBackground(dateStr, moodId) {
    await patchIndexOnDrive(fresh => {
      if (moodId) fresh.day_moods[dateStr] = moodId;
      else delete fresh.day_moods[dateStr];
    });
  }

  // 匯入批次過程中「這次動到哪幾篇＋它們的最新摘要」，批次結束時只把這幾篇套進最新索引，
  // 不會拿匯入開始時載入的（到了批次結束時可能已經過時的）本機清單整包蓋過去。
  // 摘要自己另外存一份：匯入途中只要有任何寫索引的動作（例如改串名、別的分頁存檔），
  // 本機 index 就會被換成雲端版本，新匯入的日記會從本機清單消失，不能再回頭去那裡找。
  const touchedImport = new Map();

  // ── 匯入專用：直接新增已建好的 entry（不儲存索引，批次結束後再呼叫 saveCurrentIndex）──
  async function addEntry(entry) {
    const fileDriveId = await Drive.saveEntry(entry);
    fullCache.set(entry.id, entry);
    // 加入索引（不立即寫 Drive，等批次完成後統一儲存）
    const summary = makeSummary(entry, fileDriveId);
    index.entries.push(summary);
    touchedImport.set(entry.id, summary);
  }

  // ── 匯入專用：為已存在的 entry 補充照片（不重複新增）──
  async function addImportedPhotos(id, newPhotos) {
    if (!newPhotos.length) return;
    const summary = index.entries.find(e => e.id === id);
    if (!summary) return;

    // 從 Drive 讀取完整 entry
    const entry = await Drive.loadEntry(summary.drive_file_id);
    const existing = entry.photos || [];

    // 避免重複（以 filename 比對）
    const existingNames = new Set(existing.map(p => p.filename));
    const toAdd = newPhotos.filter(p => !existingNames.has(p.filename));
    if (!toAdd.length) return;

    const merged = [...existing, ...toAdd];
    const updated = { ...entry, photos: merged, has_photos: true };

    await Drive.saveEntry(updated);
    fullCache.set(id, updated);
    const idx = index.entries.findIndex(e => e.id === id);
    const newSummary = makeSummary(updated, summary.drive_file_id);
    if (idx >= 0) index.entries[idx] = newSummary;
    touchedImport.set(id, newSummary);
  }

  // ── 匯入專用：為已存在的 entry 補充影片（不重複新增）──
  async function addImportedVideos(id, newVideos) {
    if (!newVideos.length) return;
    const summary = index.entries.find(e => e.id === id);
    if (!summary) return;

    const entry = await Drive.loadEntry(summary.drive_file_id);
    const existing = entry.videos || [];

    const existingNames = new Set(existing.map(v => v.filename));
    const toAdd = newVideos.filter(v => !existingNames.has(v.filename));
    if (!toAdd.length) return;

    const merged = [...existing, ...toAdd];
    const updated = { ...entry, videos: merged, has_videos: true };

    await Drive.saveEntry(updated);
    fullCache.set(id, updated);
    const idx = index.entries.findIndex(e => e.id === id);
    const newSummary = makeSummary(updated, summary.drive_file_id);
    if (idx >= 0) index.entries[idx] = newSummary;
    touchedImport.set(id, newSummary);
  }

  // ── 匯入專用：重新匯入時，把備份裡的變動套進已存在的日記（照片、評論、內文、日記串）──
  // fn 直接修改傳進去的副本，有改就回傳 true；沒改就不寫雲端。
  // 一律重新抓 Drive 上最新版本當底，不會蓋掉殿下在其他分頁的修改。
  async function applyImportChanges(id, fn) {
    const summary = index.entries.find(e => e.id === id);
    if (!summary?.drive_file_id) throw new Error('日記還在同步中');
    const entry = await Drive.loadEntry(summary.drive_file_id);
    const draft = JSON.parse(JSON.stringify(entry));
    draft.photos   = draft.photos   || [];
    draft.comments = draft.comments || [];
    if (!fn(draft)) return { entry, changed: false };
    draft.has_photos = draft.photos.length > 0;
    draft.has_videos = (draft.videos || []).length > 0;
    draft.has_links  = hasLinks(draft.content || '');
    draft.word_count = wordCount(draft.content || '');
    draft.comments.sort((a, b) => a.created_at.localeCompare(b.created_at));
    if (!draft.comments.length) delete draft.comments;
    await Drive.saveEntry(draft);
    fullCache.set(id, draft);
    const idx = index.entries.findIndex(e => e.id === id);
    const newSummary = makeSummary(draft, summary.drive_file_id);
    if (idx >= 0) index.entries[idx] = newSummary;
    touchedImport.set(id, newSummary);
    return { entry: draft, changed: true };
  }

  // 匯入時要一併建立的日記串（批次結束時跟索引一起存）
  const pendingImportThreads = new Map();
  function addImportedThread(thread) {
    pendingImportThreads.set(thread.id, thread);
  }

  // ── 匯入專用：批次完成後儲存最終索引 ──
  // 重新抓 Drive 上最新索引，只把這次匯入批次實際動過的那幾篇套進去，避免拿匯入開始時
  // （匯入過程可能長達數分鐘）載入的本機清單整包蓋過去，蓋掉這段期間其他分頁的變更
  async function saveCurrentIndex() {
    const summaries = [...touchedImport.values()];
    touchedImport.clear();
    const threads = [...pendingImportThreads.values()];
    pendingImportThreads.clear();
    if (!summaries.length && !threads.length) return;

    await patchIndexOnDrive(fresh => {
      // 串已經存在（重複匯入）就保留殿下可能改過的標題，不覆蓋
      for (const t of threads) if (!fresh.threads[t.id]) fresh.threads[t.id] = t;
      for (const summary of summaries) upsertRawSummaryInto(fresh, summary);
    });
  }

  return { load, create, update, remove, mergeTag, getEntry, getEntryFresh, getIndex, addEntry, addImportedPhotos, addImportedVideos, applyImportChanges, addImportedThread, saveCurrentIndex, getDayMood, getAllDayMoods, setDayMood,
           addComment, updateComment, deleteComment, getThread, getAllThreads, getThreadEntries, getThreadInfo, createThread, renameThread, setThreadCover, deleteThread, setEntryThread, restoreFromTrash };
})();
