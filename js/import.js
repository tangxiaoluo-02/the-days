// ── Day One 匯入模組 ──
const DayOneImport = (() => {

  let _parsedEntries = [];  // 解析後備匯入的 entries
  let _zipFile = null;      // JSZip 物件
  let _photoIndex = null;   // Map: 正規化key → zip路徑（parseZip 時一次建好）
  let _videoIndex = null;   // Map: 正規化key → zip路徑（影片，跟 _photoIndex 同一套邏輯）
  let _source = 'dayone';   // 'dayone' | 'lifelog'：目前選的備份是哪個 App 匯出的
  let _lifelogInfo = null;  // Lifelog 解析結果（含已刪除的日記/評論清單）
  let _importState = null;  // 匯入紀錄（Drive 上的 import_state.json）
  let _plan = null;         // 重新匯入時「Lifelog 那邊改過/刪掉」的清單，等殿下勾選
  let _decisions = new Set(); // 殿下勾選要套用的項目 key

  // 簡單的文字指紋：內容一樣指紋就一樣，用來判斷「哪一邊改過」
  function textHash(str) {
    const s = String(str || '');
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36) + ':' + s.length;
  }
  function entryIdFor(uuid) {
    return uuid.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 32);
  }

  // ── 天氣代碼 → emoji ──
  const WEATHER_EMOJI_MAP = {
    'Clear': '☀️', 'Sunny': '☀️', 'MostlySunny': '🌤',
    'PartlyCloudy': '⛅', 'MostlyCloudy': '🌥',
    'Cloudy': '☁️', 'Overcast': '☁️',
    'Drizzle': '🌦', 'Rain': '🌧', 'HeavyRain': '🌧',
    'Thunderstorm': '⛈', 'ScatteredThunderstorms': '⛈',
    'Snow': '❄️', 'Flurries': '🌨', 'Sleet': '🌨',
    'Fog': '🌫', 'Haze': '🌫', 'Smoke': '🌫',
    'Windy': '💨', 'Breezy': '💨',
    'Hot': '🔆', 'Cold': '🥶',
  };

  function weatherEmoji(code) {
    if (!code) return '🌤';
    // 完全比對
    if (WEATHER_EMOJI_MAP[code]) return WEATHER_EMOJI_MAP[code];
    // 部分比對（Day One 有時有複合代碼）
    for (const [key, emoji] of Object.entries(WEATHER_EMOJI_MAP)) {
      if (code.toLowerCase().includes(key.toLowerCase())) return emoji;
    }
    return '🌤';
  }

  // ── Day One UTC 日期 → 本地時區 ISO ──
  function toLocal(dateStr) {
    const d = new Date(dateStr);
    if (isNaN(d)) return toLocalISOString(new Date());
    return toLocalISOString(d);
  }

  // ══════════════════════════════════
  //  步驟 1 → 2：解析 ZIP
  // ══════════════════════════════════
  // 瀏覽器端的 zip 解析超過這個大小容易發生 32-bit 數字溢位，誤判成「損毀」
  const MAX_SAFE_ZIP_SIZE = 1.8 * 1024 * 1024 * 1024; // 1.8GB

  async function handleFileSelect(file) {
    // 顯示「分析中」
    document.getElementById('import-analyzing').classList.remove('hidden');
    document.querySelector('.import-file-btn').style.opacity = '0.5';

    try {
      if (file.size > MAX_SAFE_ZIP_SIZE) {
        const err = new Error(
          `檔案太大了（${(file.size / 1024 / 1024 / 1024).toFixed(1)}GB）。瀏覽器處理這麼大的 zip 檔案容易出錯，` +
          `建議改成分批匯出（例如一次匯出幾個月的日記），把每批的檔案控制在 2GB 以內會比較穩定。`
        );
        err.isSizeError = true;
        throw err;
      }

      const zip = await JSZip.loadAsync(file);
      _zipFile = zip;

      // 有 notes.data 就是 Lifelog 備份，否則當作 Day One 匯出的 JSON
      const lifelogNotesPath = Object.keys(zip.files).find(p =>
        /(^|\/)notes\.data$/.test(p) && !p.includes('__MACOSX') && !zip.files[p].dir
      );
      _source = lifelogNotesPath ? 'lifelog' : 'dayone';

      let allEntries = [];
      let lifelogInfo = null;

      if (lifelogNotesPath) {
        lifelogInfo = await parseLifelog(zip, lifelogNotesPath);
        allEntries = lifelogInfo.entries;
        if (!allEntries.length) throw new Error('備份裡沒有可匯入的日記（已刪除的日記不會匯入）');
        // 讀匯入紀錄：讀不到就停下來，不然會把殿下刪過的日記又加回來
        await EntryManager.load();
        try { _importState = await Drive.loadImportState(); }
        catch (e) { throw new Error('讀取上次的匯入紀錄失敗，請檢查網路後再試一次'); }
        _lifelogInfo = lifelogInfo;
        _plan = await buildLifelogPlan(lifelogInfo);
      } else {
        // 找所有 JSON 日記檔（排除 __MACOSX 雜物）
        const jsonPaths = Object.keys(zip.files).filter(p =>
          p.endsWith('.json') && !p.includes('__MACOSX') && !zip.files[p].dir
        );

        if (!jsonPaths.length) throw new Error('找不到日記檔，請確認是 Day One（JSON）或 Lifelog 的備份 ZIP');

        for (const path of jsonPaths) {
          const text = await zip.files[path].async('text');
          let data;
          try { data = JSON.parse(text); } catch { continue; }
          if (Array.isArray(data.entries)) allEntries = allEntries.concat(data.entries);
        }

        if (!allEntries.length) throw new Error('未找到任何日記內容，請確認 ZIP 格式正確');
      }

      _parsedEntries = allEntries;

      // ── 掃描 ZIP 中的實際圖片檔，建立索引 ──
      // 索引 key：檔名（不含副檔名）小寫，方便比對 Day One identifier
      _photoIndex = new Map();
      const imageExts = /\.(jpe?g|heic|heif|png|gif|webp)$/i;
      for (const [zipPath, zipEntry] of Object.entries(zip.files)) {
        if (zipEntry.dir || zipPath.includes('__MACOSX')) continue;
        if (!imageExts.test(zipPath)) continue;
        const basename = zipPath.split('/').pop();                    // e.g. "7BA3F4.jpeg"
        const nameNoExt = basename.replace(/\.[^.]+$/, '').toLowerCase(); // e.g. "7ba3f4"
        _photoIndex.set(nameNoExt, zipPath);
        // 也用完整 basename 小寫做 key（備用）
        _photoIndex.set(basename.toLowerCase(), zipPath);
      }
      let zipImageCount = new Set(_photoIndex.values()).size; // 實際圖片檔數量
      // Lifelog：評論裡的附件也算進來
      const allPhotosOf = e => [...(e.photos || []), ...(e.comments || []).flatMap(c => c.srcPhotos || [])];
      const allVideosOf = e => [...(e.videos || []), ...(e.comments || []).flatMap(c => c.srcVideos || [])];
      if (_source === 'lifelog') {
        // Lifelog 備份裡還有大頭貼之類沒被日記引用的圖，只算日記真的用到、且找得到檔案的
        zipImageCount = allEntries.reduce(
          (n, e) => n + allPhotosOf(e).filter(p => _photoIndex.has(p.identifier.toLowerCase())).length, 0);
      }

      // ── 掃描 ZIP 中的實際影片檔，建立索引（跟照片同一套邏輯）──
      _videoIndex = new Map();
      const videoExts = /\.(mp4|mov|m4v|avi)$/i;
      for (const [zipPath, zipEntry] of Object.entries(zip.files)) {
        if (zipEntry.dir || zipPath.includes('__MACOSX')) continue;
        if (!videoExts.test(zipPath)) continue;
        const basename = zipPath.split('/').pop();
        const nameNoExt = basename.replace(/\.[^.]+$/, '').toLowerCase();
        _videoIndex.set(nameNoExt, zipPath);
        _videoIndex.set(basename.toLowerCase(), zipPath);
      }
      let zipVideoCount = new Set(_videoIndex.values()).size;

      // 計算 JSON 記錄的照片/影片數
      const totalPhotos = allEntries.reduce((sum, e) => sum + allPhotosOf(e).length, 0);
      const totalVideos = allEntries.reduce((sum, e) => sum + allVideosOf(e).length, 0);
      const totalLive   = allEntries.reduce((sum, e) => sum + allPhotosOf(e).filter(p => p.live).length, 0);
      if (_source === 'lifelog') {
        // 原況照片的小影片也放在 video/ 資料夾，這裡只算「一般影片」真的找得到的
        zipVideoCount = allEntries.reduce(
          (n, e) => n + allVideosOf(e).filter(v => _videoIndex.has(v.identifier.toLowerCase())).length, 0);
      }

      // 日期範圍
      const dates = allEntries.map(e => e.creationDate).filter(Boolean).sort();
      const dateFrom = dates[0] ? new Date(dates[0]).toLocaleDateString('zh-TW') : '—';
      const dateTo   = dates[dates.length - 1] ? new Date(dates[dates.length - 1]).toLocaleDateString('zh-TW') : '—';

      // ── 來源提示（Lifelog 才有）──
      let sourceHint = '';
      if (lifelogInfo) {
        const skipNote = lifelogInfo.skippedDeleted > 0
          ? `（已略過 ${lifelogInfo.skippedDeleted} 則已刪除的日記）` : '';
        sourceHint = `<div class="import-photo-hint ok">📒 偵測到 Lifelog 備份${skipNote}</div>`;
        if (lifelogInfo.threadCount || lifelogInfo.commentCount) {
          const parts = [];
          if (lifelogInfo.threadCount)  parts.push(`${lifelogInfo.threadCount} 條日記串`);
          if (lifelogInfo.commentCount) parts.push(`${lifelogInfo.commentCount} 則評論`);
          sourceHint += `<div class="import-photo-hint ok">🧵 會一起還原 ${parts.join('、')}</div>`;
        }
        if (lifelogInfo.otherMedia > 0) {
          sourceHint += `<div class="import-photo-hint warn">⚠️ 有 ${lifelogInfo.otherMedia} 個語音或其他附件，目前不支援匯入（文字、照片、影片不受影響）</div>`;
        }
      }

      // ── 照片狀態提示 ──
      let photoHint = '';
      if (totalPhotos === 0) {
        photoHint = `<div class="import-photo-hint ok">✅ 此批次無照片</div>`;
      } else if (zipImageCount === 0) {
        photoHint = `<div class="import-photo-hint warn">⚠️ ZIP 中找不到圖片檔案（共 ${totalPhotos} 筆照片記錄），請重新匯出${_source === 'dayone' ? '並勾選「包含照片」' : '，且不要手動修改或移動備份裡的檔案'}</div>`;
      } else if (zipImageCount < totalPhotos) {
        photoHint = `<div class="import-photo-hint warn">⚠️ ZIP 中找到 ${zipImageCount} 個圖片檔，JSON 記錄 ${totalPhotos} 筆，可能有部分缺少</div>`;
      } else {
        photoHint = `<div class="import-photo-hint ok">✅ ZIP 中找到 ${zipImageCount} 個圖片檔，與記錄相符</div>`;
      }

      // ── 影片狀態提示（跟照片同一套邏輯）──
      let videoHint = '';
      if (totalVideos === 0) {
        videoHint = '';
      } else if (zipVideoCount === 0) {
        videoHint = `<div class="import-photo-hint warn">⚠️ ZIP 中找不到影片檔案（共 ${totalVideos} 筆影片記錄），請重新匯出並勾選「包含影片」</div>`;
      } else if (zipVideoCount < totalVideos) {
        videoHint = `<div class="import-photo-hint warn">⚠️ ZIP 中找到 ${zipVideoCount} 個影片檔，JSON 記錄 ${totalVideos} 筆，可能有部分缺少</div>`;
      } else {
        videoHint = `<div class="import-photo-hint ok">✅ ZIP 中找到 ${zipVideoCount} 個影片檔，與記錄相符</div>`;
      }

      // 渲染摘要
      document.getElementById('import-summary').innerHTML = `
        <div class="import-summary-stats">
          <div class="import-stat">
            <div class="import-stat-num">${allEntries.length}</div>
            <div class="import-stat-label">篇日記</div>
          </div>
          <div class="import-stat">
            <div class="import-stat-num">${totalPhotos}</div>
            <div class="import-stat-label">張照片記錄</div>
          </div>
          <div class="import-stat">
            <div class="import-stat-num">${zipImageCount}</div>
            <div class="import-stat-label">ZIP 圖片檔</div>
          </div>
          ${totalVideos > 0 ? `
          <div class="import-stat">
            <div class="import-stat-num">${totalVideos}</div>
            <div class="import-stat-label">支影片記錄</div>
          </div>
          <div class="import-stat">
            <div class="import-stat-num">${zipVideoCount}</div>
            <div class="import-stat-label">ZIP 影片檔</div>
          </div>` : ''}
        </div>
        <div class="import-date-range">📅 ${dateFrom} ～ ${dateTo}</div>
        ${sourceHint}
        ${totalLive ? `<div class="import-photo-hint ok">✨ 其中 ${totalLive} 張是原況照片（會動的照片），會保留動態</div>` : ''}
        ${photoHint}
        ${videoHint}
        ${_source === 'lifelog' ? renderPlan(_plan) : ''}
      `;

      goStep(2);
    } catch (e) {
      if (e.isSizeError) {
        alert(e.message); // 這類訊息需要殿下讀完並回去操作，用彈窗確保不會被3秒toast錯過
      } else {
        App.toast('解析失敗：' + e.message, 'error');
      }
    } finally {
      document.getElementById('import-analyzing').classList.add('hidden');
      document.querySelector('.import-file-btn').style.opacity = '';
    }
  }

  // ══════════════════════════════════
  //  步驟 2 → 3：開始匯入
  // ══════════════════════════════════
  async function runImport() {
    // 殿下在清單上勾了哪些（要先讀，切到下一步畫面就看不到了）
    _decisions = new Set([...document.querySelectorAll('#import-summary .import-review input[type=checkbox]')]
      .filter(c => c.checked).map(c => c.dataset.key));
    goStep(3);

    const total = _parsedEntries.length;
    let done = 0, newCount = 0, photoOnly = 0, photoMissing = 0, updatedCount = 0, errors = 0;

    const setProgress = (msg) => {
      const pct = total > 0 ? Math.round((done / total) * 100) : 0;
      document.getElementById('import-progress-bar').style.width = pct + '%';
      document.getElementById('import-progress-text').textContent =
        msg || `處理中… ${done} / ${total}`;
    };

    setProgress('準備中…');

    // 按日期由舊到新排序，讓索引最終排序正確
    const sorted = [..._parsedEntries].sort(
      (a, b) => new Date(a.creationDate) - new Date(b.creationDate)
    );

    for (const e of sorted) {
      try {
        const preview = (e.text || '').slice(0, 40).replace(/\n/g, ' ');
        document.getElementById('import-current-entry').textContent =
          preview ? `「${preview}…」` : '';

        const result = await importOneEntry(e);
        if (result === 'new')            newCount++;
        else if (result === 'photo-only') photoOnly++;
        else if (result === 'no-photos')  photoMissing++;
        else if (result === 'updated')    updatedCount++;

        done++;
        setProgress(`處理中… ${done} / ${total}`);
      } catch (err) {
        console.error('[Import] 失敗:', err, e);
        errors++;
        done++;
        setProgress(`處理中… ${done} / ${total}（${errors} 筆錯誤）`);
      }
    }

    // 批次儲存最終索引（一定要在下面任何其他寫索引的動作之前）
    try {
      await EntryManager.saveCurrentIndex();
    } catch (err) {
      console.error('[Import] 儲存索引失敗:', err);
    }

    // Lifelog：串名更新、殿下勾選要刪掉的日記
    let removedCount = 0, stateSaveFailed = false;
    if (_source === 'lifelog') {
      setProgress('套用其他變更…');
      for (const t of _plan.threadRenames) {
        if (!_decisions.has(t.key)) continue;
        try { await EntryManager.renameThread(t.threadId, t.newTitle); }
        catch (err) { console.error('[Import] 串改名失敗:', err); errors++; }
      }
      const st = lifelogState();
      for (const d of _plan.deletions) {
        if (_decisions.has(d.key)) {
          try { await EntryManager.remove(d.id); removedCount++; }
          catch (err) { console.error('[Import] 刪除失敗:', err); errors++; }
        } else if (st.entries[d.id]) {
          st.entries[d.id].gone = true; // 殿下選擇保留：下次不再問
        }
      }
      // 這份備份裡每個串目前的名字，記下來給下次比對
      for (const t of _lifelogInfo.threadList) st.threads[t.id] = { title: t.title };
      try { await Drive.saveImportState(_importState); }
      catch (err) { console.error('[Import] 儲存匯入紀錄失敗:', err); stateSaveFailed = true; }
    }

    // 重新整理視圖
    App.refreshCurrentView();

    // 顯示完成
    const lines = [];
    if (newCount > 0)      lines.push(`新增 ${newCount} 篇日記`);
    if (photoOnly > 0)     lines.push(`補充 ${photoOnly} 篇的照片／影片`);
    if (updatedCount > 0)  lines.push(`同步更新 ${updatedCount} 篇`);
    if (removedCount > 0)  lines.push(`${removedCount} 篇移到回收桶`);
    if (errors > 0)        lines.push(`${errors} 篇發生錯誤`);

    let doneText = lines.length ? lines.join('、') + ' 🎉' : '沒有需要更新的內容';
    if (photoMissing > 0) {
      doneText += _source === 'lifelog'
        ? `\n\n⚠️ 有 ${photoMissing} 篇日記在 ZIP 中找不到對應的照片檔案。\n請確認備份 ZIP 沒有被手動修改或移動過檔案。`
        : `\n\n⚠️ 有 ${photoMissing} 篇日記在 ZIP 中找不到對應的照片或影片檔案。\n請重新從 Day One 匯出，並確認有勾選「包含照片」與「包含影片」。`;
    }
    if (stateSaveFailed) {
      doneText += '\n\n⚠️ 匯入紀錄沒有存成功（網路問題）。日記本身已經匯入，但下次重新匯入時，你在 The Days 刪過的匯入日記可能會被加回來。';
    }
    document.getElementById('import-done-text').textContent = doneText;
    document.getElementById('import-done-text').style.whiteSpace = 'pre-wrap';

    goStep(4);
  }

  // ══════════════════════════════════
  //  單篇日記匯入（含重複偵測）
  //  回傳 'new' | 'photo-only' | 'skip'
  // ══════════════════════════════════
  async function importOneEntry(dayOneEntry) {
    const createdAt = toLocal(dayOneEntry.creationDate);
    const updatedAt = toLocal(dayOneEntry.modifiedDate || dayOneEntry.creationDate);

    // 計算此 entry 的 ID
    const id = dayOneEntry.uuid
      ? dayOneEntry.uuid.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 32)
      : 'imp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);

    // ── 重複偵測 ──
    const existingSummary = EntryManager.getIndex().find(e => e.id === id);

    if (_source === 'lifelog') {
      const snap = lifelogState().entries[id];
      if (existingSummary) return importLifelogExisting(dayOneEntry, id, existingSummary, snap, createdAt);
      if (snap) return 'skip'; // 以前匯入過、殿下在 The Days 刪掉了 → 不要再加回來
    }

    if (existingSummary) {
      // 已存在 → 照片、影片分開檢查，各自嘗試補充缺的那一種
      // （不能像以前一樣只要 has_photos 就整篇跳過，因為現在還可能缺影片）
      let addedCount = 0, missingSomething = false;

      if (!existingSummary.has_photos) {
        const dayOnePhotos = dayOneEntry.photos || [];
        if (dayOnePhotos.length) {
          const photos = await uploadPhotos(dayOnePhotos, createdAt);
          if (photos.length > 0) {
            await EntryManager.addImportedPhotos(id, photos);
            addedCount += photos.length;
          } else {
            missingSomething = true; // 有記錄但 ZIP 裡找不到
          }
        }
      }

      if (!existingSummary.has_videos) {
        const dayOneVideos = dayOneEntry.videos || [];
        if (dayOneVideos.length) {
          const videos = await uploadVideos(dayOneVideos, createdAt);
          if (videos.length > 0) {
            await EntryManager.addImportedVideos(id, videos);
            addedCount += videos.length;
          } else {
            missingSomething = true;
          }
        }
      }

      if (addedCount > 0) return 'photo-only';
      if (missingSomething) return 'no-photos';
      return 'skip';
    }

    // ── 全新 entry ──

    // 標籤
    const tagIds = [];
    if (Array.isArray(dayOneEntry.tags)) {
      for (const tagName of dayOneEntry.tags) {
        if (tagName?.trim()) {
          tagIds.push(await TagManager.getOrCreate(tagName.trim()));
        }
      }
    }

    // 照片
    const photos = await uploadPhotos(dayOneEntry.photos || [], createdAt);

    // 影片（不壓縮，原檔上傳）
    const videos = await uploadVideos(dayOneEntry.videos || [], createdAt);

    // 天氣
    let weather = null;
    if (dayOneEntry.weather) {
      const w = dayOneEntry.weather;
      const code = w.conditionCode || w.weatherCode || '';
      weather = {
        icon:        weatherEmoji(code),
        condition:   w.conditionDescription || w.weatherServiceName || code || '未知',
        temperature: w.temperatureCelsius != null ? Math.round(w.temperatureCelsius) : null,
      };
    }

    // 位置
    let location = null;
    if (dayOneEntry.location) {
      const loc = dayOneEntry.location;
      const parts = [loc.placeName, loc.localityName, loc.administrativeArea, loc.country]
        .map(s => s?.trim()).filter(Boolean);
      const unique = [...new Set(parts)];
      if (unique.length) {
        location = {
          name: unique.slice(0, 3).join(', '),
          lat: loc.latitude  ?? null,
          lon: loc.longitude ?? null,
        };
      }
    }

    const content = (dayOneEntry.text || '').replace(/!?\[[^\]]*\]\(dayone-moment:\/\/[^)]*\)/g, '').trim();
    const entry = {
      id,
      created_at:  createdAt,
      updated_at:  updatedAt,
      content,
      photos,
      videos,
      tags:        tagIds,
      has_links:   /https?:\/\/[^\s)>"]+/.test(content),
      has_photos:  photos.length > 0,
      has_videos:  videos.length > 0,
      weather,
      location,
      word_count:  content.replace(/\s+/g, '').length,
    };
    if (dayOneEntry.comments?.length) {
      entry.comments = [];
      for (const c of dayOneEntry.comments) entry.comments.push(await withCommentMedia(c, createdAt));
    }
    if (dayOneEntry.thread) {
      entry.thread_id = dayOneEntry.thread.id;
      EntryManager.addImportedThread(dayOneEntry.thread);
    }

    await EntryManager.addEntry(entry);
    if (_source === 'lifelog') recordSnapshot(id, dayOneEntry, entry, new Set(photos.map(p => p.filename)), new Set(videos.map(v => v.filename)), null);
    return 'new';
  }

  // ══════════════════════════════════
  //  Lifelog 重新匯入：跟「匯入紀錄」比對，分清楚是哪一邊改過
  // ══════════════════════════════════
  function lifelogState() {
    if (!_importState.lifelog) _importState.lifelog = { entries: {}, threads: {} };
    _importState.lifelog.entries = _importState.lifelog.entries || {};
    _importState.lifelog.threads = _importState.lifelog.threads || {};
    return _importState.lifelog;
  }

  // 存進日記的評論不需要解析時才用的欄位
  function stripComment(c) {
    const { srcHash, srcPhotos, srcVideos, ...rest } = c;
    return rest;
  }

  // 評論＋它的附件（上傳後換成 The Days 的 photos/videos 格式）
  async function withCommentMedia(c, createdAt, skip = new Set()) {
    const out = stripComment(c);
    const photos = await uploadPhotos((c.srcPhotos || []).filter(p => !skip.has(p.identifier)), createdAt);
    const videos = await uploadVideos((c.srcVideos || []).filter(v => !skip.has(v.identifier)), createdAt);
    if (photos.length) out.photos = photos;
    if (videos.length) out.videos = videos;
    return out;
  }

  // 記下「這次匯入後」兩邊的樣子：Lifelog 那邊的內容指紋、看過的照片和評論、所屬的串；
  // The Days 這邊的內容指紋（下次用來判斷殿下有沒有在 The Days 改過）
  function recordSnapshot(id, src, finalEntry, seenPhotos, seenVideos, oldSnap) {
    const cm = {};
    // 以前看過、這次備份裡已經沒有的評論（Lifelog 刪掉了）也留著，避免哪天又被當新的加回來
    for (const [cid, v] of Object.entries(oldSnap?.cm || {})) cm[cid] = { ...v, gone: true };
    for (const c of src.comments || []) {
      const cur = (finalEntry.comments || []).find(x => x.id === c.id);
      // md：這則評論「已經處理過」的附件檔名（有成功上傳的；殿下之後刪掉也不會再加回來）
      const md = new Set(oldSnap?.cm?.[c.id]?.md || []);
      for (const m of [...(cur?.photos || []), ...(cur?.videos || [])]) md.add(m.filename);
      cm[c.id] = { sh: c.srcHash, th: cur ? textHash(cur.content) : null, md: [...md] };
    }
    lifelogState().entries[id] = {
      sh: src.srcHash,
      th: textHash(finalEntry.content),
      ph: [...seenPhotos],
      vd: [...seenVideos],
      cm,
      tr: src.thread?.id || null,
    };
  }

  async function importLifelogExisting(src, id, summary, snap, createdAt) {
    // 照片：只補「上次匯入後 Lifelog 才新增」的（殿下在 The Days 刪掉的不會回來）
    const seen = new Set(snap ? snap.ph : (summary.has_photos ? src.photos.map(p => p.identifier) : []));
    const newPhotos = src.photos.filter(p => !seen.has(p.identifier));
    const uploaded = newPhotos.length ? await uploadPhotos(newPhotos, createdAt) : [];
    uploaded.forEach(p => seen.add(p.filename));

    // 影片：同一套「只補新的」規則
    const seenV = new Set(snap ? (snap.vd || []) : (summary.has_videos ? (src.videos || []).map(v => v.identifier) : []));
    const newVideos = (src.videos || []).filter(v => !seenV.has(v.identifier));
    const uploadedV = newVideos.length ? await uploadVideos(newVideos, createdAt) : [];
    uploadedV.forEach(v => seenV.add(v.filename));

    // 評論：全新的評論（連附件）先準備好；已有的評論只補 Lifelog 新增的附件
    const preparedNew = new Map();
    const addedMedia  = new Map();
    for (const c of src.comments || []) {
      const s = snap?.cm?.[c.id];
      if (!s) { preparedNew.set(c.id, c); continue; }
      const done = new Set(s.md || []);
      const extra = {
        photos: await uploadPhotos((c.srcPhotos || []).filter(p => !done.has(p.identifier)), createdAt),
        videos: await uploadVideos((c.srcVideos || []).filter(v => !done.has(v.identifier)), createdAt),
      };
      if (extra.photos.length || extra.videos.length) addedMedia.set(c.id, extra);
    }
    // 還沒有匯入紀錄時（以前的版本匯入的），評論已經存在就不要重傳附件
    const existingIds = snap ? new Set() : new Set(((await EntryManager.getEntryFresh(id)).comments || []).map(c => c.id));
    for (const [cid, c] of preparedNew) {
      preparedNew.set(cid, existingIds.has(cid) ? stripComment(c) : await withCommentMedia(c, createdAt));
    }

    const deletedHere = new Set(_plan.commentDeletions.filter(d => d.entryId === id && _decisions.has(d.key)).map(d => d.commentId));
    const newTr = src.thread?.id || null;

    const { entry: finalEntry, changed } = await EntryManager.applyImportChanges(id, entry => {
      let ch = false;
      // 新照片、新影片
      const names = new Set(entry.photos.map(p => p.filename));
      for (const p of uploaded) if (!names.has(p.filename)) { entry.photos.push(p); ch = true; }
      entry.videos = entry.videos || [];
      const vnames = new Set(entry.videos.map(v => v.filename));
      for (const v of uploadedV) if (!vnames.has(v.filename)) { entry.videos.push(v); ch = true; }
      // 已有評論的新附件
      for (const [cid, extra] of addedMedia) {
        const cur = entry.comments.find(x => x.id === cid);
        if (!cur) continue; // 殿下刪掉了這則評論
        if (extra.photos.length) cur.photos = [...(cur.photos || []), ...extra.photos];
        if (extra.videos.length) cur.videos = [...(cur.videos || []), ...extra.videos];
        ch = true;
      }

      // 評論：新的補上；殿下勾選的修改套用；殿下勾選的刪除移除
      for (const c of src.comments || []) {
        const s = snap?.cm?.[c.id];
        const cur = entry.comments.find(x => x.id === c.id);
        if (!s) {
          if (!cur) { entry.comments.push(preparedNew.get(c.id)); ch = true; }
        } else if (cur && c.srcHash !== s.sh && _decisions.has('c:' + c.id)) {
          cur.content = c.content;
          cur.updated_at = c.updated_at;
          ch = true;
        }
      }
      if (deletedHere.size) {
        const before = entry.comments.length;
        entry.comments = entry.comments.filter(c => !deletedHere.has(c.id));
        if (entry.comments.length !== before) ch = true;
      }

      // 內文：殿下勾選要用 Lifelog 新版的
      if (_decisions.has('e:' + id) && entry.content !== src.text.trim()) {
        entry.content = src.text.trim();
        entry.updated_at = toLocal(src.modifiedDate || src.creationDate);
        ch = true;
      }

      // 日記串：Lifelog 換了串，而且殿下沒在 The Days 動過這篇的串 → 跟著換
      if (snap) {
        if (newTr !== snap.tr && (entry.thread_id || null) === snap.tr) {
          if (newTr) { entry.thread_id = newTr; EntryManager.addImportedThread(src.thread); }
          else delete entry.thread_id;
          ch = true;
        }
      } else if (newTr && !entry.thread_id) {
        // 第一次有匯入紀錄（以前的版本匯入的）：只補上沒有的串
        entry.thread_id = newTr;
        EntryManager.addImportedThread(src.thread);
        ch = true;
      }
      return ch;
    });

    // 殿下勾選刪掉、或在 Lifelog 刪掉但殿下保留的評論，都記成「看過了」
    const nextSnapSrc = { ...src, comments: src.comments || [] };
    recordSnapshot(id, nextSnapSrc, finalEntry, seen, seenV, snap);
    for (const d of _plan.commentDeletions) {
      if (d.entryId === id) lifelogState().entries[id].cm[d.commentId] = { gone: true };
    }

    if ((newPhotos.length && uploaded.length < newPhotos.length) || (newVideos.length && uploadedV.length < newVideos.length)) {
      if (!changed) return 'no-photos';
    }
    return changed ? 'updated' : 'skip';
  }

  // 找出「Lifelog 那邊改過/刪掉」需要殿下決定的項目
  async function buildLifelogPlan(info) {
    const st = lifelogState();
    const byId = new Map(EntryManager.getIndex().map(e => [e.id, e]));
    const plan = { edits: [], commentEdits: [], threadRenames: [], deletions: [], commentDeletions: [] };

    for (const e of info.entries) {
      const id = entryIdFor(e.uuid);
      const snap = st.entries[id], sum = byId.get(id);
      if (!snap || !sum) continue; // 全新的、或殿下在 The Days 刪掉的 → 不用問
      const textChanged = e.srcHash !== snap.sh;
      const changedComments = (e.comments || []).filter(c => snap.cm?.[c.id]?.sh && c.srcHash !== snap.cm[c.id].sh);
      const lifelogDeletedComments = info.deletedComments.filter(d => d.entryId === id && snap.cm?.[d.commentId] && !snap.cm[d.commentId].gone);
      if (!textChanged && !changedComments.length && !lifelogDeletedComments.length) continue;

      let full;
      try { full = await EntryManager.getEntryFresh(id); } catch { continue; }
      const date = sum.created_at;
      if (textChanged) {
        const conflict = textHash(full.content) !== snap.th;
        plan.edits.push({ key: 'e:' + id, id, date, conflict, newText: e.text, curText: full.content });
      }
      for (const c of changedComments) {
        const cur = (full.comments || []).find(x => x.id === c.id);
        if (!cur) continue; // 殿下在 The Days 刪掉了這則評論
        const conflict = textHash(cur.content) !== snap.cm[c.id].th;
        plan.commentEdits.push({ key: 'c:' + c.id, id, date, conflict, newText: c.content, curText: cur.content });
      }
      for (const d of lifelogDeletedComments) {
        const cur = (full.comments || []).find(x => x.id === d.commentId);
        if (!cur) continue;
        plan.commentDeletions.push({ key: 'cd:' + d.commentId, entryId: id, commentId: d.commentId, date, curText: cur.content });
      }
    }

    // 整篇在 Lifelog 被刪掉的日記
    for (const id of info.deletedEntryIds) {
      const snap = st.entries[id], sum = byId.get(id);
      if (!snap || !sum || snap.gone) continue;
      plan.deletions.push({ key: 'd:' + id, id, date: sum.created_at, curText: sum.preview || '' });
    }
    // 整篇被刪掉的日記底下的評論，不另外問（跟著日記走）
    const deletedSet = new Set(info.deletedEntryIds);
    plan.commentDeletions = plan.commentDeletions.filter(d => !deletedSet.has(d.entryId));

    // 串名：Lifelog 改了名字
    for (const t of info.threadList) {
      const s = st.threads[t.id], cur = EntryManager.getThread(t.id);
      if (!s || !cur || s.title === t.title || cur.title === t.title) continue;
      plan.threadRenames.push({ key: 't:' + t.id, threadId: t.id, newTitle: t.title, curTitle: cur.title, conflict: cur.title !== s.title });
    }
    return plan;
  }

  // 「需要殿下決定」的勾選清單
  function renderPlan(plan) {
    if (!plan) return '';
    const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const short = s => esc(String(s || '').replace(/\s+/g, ' ').trim().slice(0, 70)) || '（無文字）';
    const day = iso => new Date(iso).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' });
    const row = (key, checked, title, body) => `
      <label class="review-row">
        <input type="checkbox" data-key="${esc(key)}" ${checked ? 'checked' : ''}>
        <div class="review-text"><div class="review-title">${title}</div>${body}</div>
      </label>`;
    const both = c => c ? '<span class="review-conflict">兩邊都改過</span>' : '';
    const diff = it => `<div class="review-line"><b>Lifelog 新版：</b>${short(it.newText)}</div>
                        <div class="review-line old"><b>The Days 目前：</b>${short(it.curText)}</div>`;

    const sections = [];
    if (plan.edits.length) sections.push(`<div class="review-head">✏️ Lifelog 修改過的日記（勾選＝用 Lifelog 新版取代）</div>` +
      plan.edits.map(it => row(it.key, !it.conflict, `${day(it.date)} ${both(it.conflict)}`, diff(it))).join(''));
    if (plan.commentEdits.length) sections.push(`<div class="review-head">💬 Lifelog 修改過的評論（勾選＝用新版取代）</div>` +
      plan.commentEdits.map(it => row(it.key, !it.conflict, `${day(it.date)} 那篇的評論 ${both(it.conflict)}`, diff(it))).join(''));
    if (plan.threadRenames.length) sections.push(`<div class="review-head">🧵 Lifelog 改了串名（勾選＝跟著改）</div>` +
      plan.threadRenames.map(it => row(it.key, !it.conflict, `「${esc(it.curTitle)}」→「${esc(it.newTitle)}」 ${both(it.conflict)}`, '')).join(''));
    if (plan.deletions.length) sections.push(`<div class="review-head">🗑️ Lifelog 已刪除的日記（勾選＝移到回收桶，不勾＝保留）</div>` +
      plan.deletions.map(it => row(it.key, false, day(it.date), `<div class="review-line">${short(it.curText)}</div>`)).join(''));
    if (plan.commentDeletions.length) sections.push(`<div class="review-head">🗑️ Lifelog 已刪除的評論（勾選＝刪除，不勾＝保留）</div>` +
      plan.commentDeletions.map(it => row(it.key, false, `${day(it.date)} 那篇的評論`, `<div class="review-line">${short(it.curText)}</div>`)).join(''));
    if (!sections.length) return '';
    return `<div class="import-review"><div class="review-intro">這份備份跟上次匯入時比，有些地方在 Lifelog 改過或刪掉了，請勾選要怎麼處理：</div>${sections.join('')}</div>`;
  }

  // ── 上傳一篇 entry 的所有照片，回傳 photo 物件陣列 ──
  async function uploadPhotos(dayOnePhotos, createdAt) {
    const photos = [];
    if (!Array.isArray(dayOnePhotos) || !_zipFile) return photos;
    for (const p of dayOnePhotos) {
      try {
        const file = await extractPhoto(p);
        if (file) {
          const yearMonth = createdAt.slice(0, 7);
          const compressed = await compressForImport(file);
          const driveId = await Drive.uploadPhoto(compressed, yearMonth);
          const photo = {
            drive_file_id: driveId,
            filename: file.name,
            taken_at: p.date ? toLocal(p.date) : null,
          };
          // 原況照片：把那幾秒的小影片也傳上去，掛在這張照片身上（傳失敗就當一般照片）
          if (p.live) {
            try {
              const liveFile = await extractVideo({ identifier: p.live });
              if (liveFile) photo.live_video_id = await Drive.uploadVideo(liveFile, yearMonth);
            } catch (err) { console.warn('[Import] 原況照片的影片上傳失敗（保留照片）:', err); }
          }
          photos.push(photo);
        }
      } catch (err) {
        console.warn('[Import] 照片上傳失敗（略過）:', err);
      }
    }
    return photos;
  }

  // ══════════════════════════════════
  //  從 ZIP 提取照片（使用預建索引）
  // ══════════════════════════════════
  async function extractPhoto(photo) {
    if (!_zipFile || !_photoIndex) return null;

    const identifier = (photo.identifier || '').trim();
    const md5        = (photo.md5 || '').trim();
    const type       = (photo.type || 'jpeg').toLowerCase();

    // 依序嘗試各種可能的 key
    const keys = [];
    if (identifier) {
      keys.push(identifier.toLowerCase());
      // Day One identifier 有時帶連字號，有時沒有
      keys.push(identifier.toLowerCase().replace(/-/g, ''));
    }
    if (md5) {
      keys.push(md5.toLowerCase());
    }

    for (const key of keys) {
      const zipPath = _photoIndex.get(key);
      if (zipPath && _zipFile.files[zipPath]) {
        const blob = await _zipFile.files[zipPath].async('blob');
        const ext  = zipPath.split('.').pop().toLowerCase();
        return new File([blob], zipPath.split('/').pop(), { type: mimeForExt(ext) });
      }
    }

    // 最後備用：直接掃描（處理 identifier 只是 key 的一部分的情況）
    if (identifier) {
      for (const [key, zipPath] of _photoIndex) {
        if (key.includes(identifier.toLowerCase()) || identifier.toLowerCase().includes(key)) {
          const blob = await _zipFile.files[zipPath].async('blob');
          const ext  = zipPath.split('.').pop().toLowerCase();
          return new File([blob], zipPath.split('/').pop(), { type: mimeForExt(ext) });
        }
      }
    }

    return null;
  }

  function mimeForExt(ext) {
    return { png: 'image/png', heic: 'image/heic', gif: 'image/gif',
             webp: 'image/webp', jpg: 'image/jpeg', jpeg: 'image/jpeg' }[ext] || 'image/jpeg';
  }

  // ── 上傳一篇 entry 的所有影片，回傳 video 物件陣列（不壓縮，原檔上傳）──
  async function uploadVideos(dayOneVideos, createdAt) {
    const videos = [];
    if (!Array.isArray(dayOneVideos) || !_zipFile) return videos;
    for (const v of dayOneVideos) {
      try {
        const file = await extractVideo(v);
        if (file) {
          const yearMonth = createdAt.slice(0, 7);
          const driveId = await Drive.uploadVideo(file, yearMonth);
          videos.push({ drive_file_id: driveId, filename: file.name, size: file.size });
        }
      } catch (err) {
        console.warn('[Import] 影片上傳失敗（略過）:', err);
      }
    }
    return videos;
  }

  // ══════════════════════════════════
  //  從 ZIP 提取影片（跟 extractPhoto 同一套邏輯）
  // ══════════════════════════════════
  async function extractVideo(video) {
    if (!_zipFile || !_videoIndex) return null;

    const identifier = (video.identifier || '').trim();
    const md5        = (video.md5 || '').trim();

    const keys = [];
    if (identifier) {
      keys.push(identifier.toLowerCase());
      keys.push(identifier.toLowerCase().replace(/-/g, ''));
    }
    if (md5) keys.push(md5.toLowerCase());

    for (const key of keys) {
      const zipPath = _videoIndex.get(key);
      if (zipPath && _zipFile.files[zipPath]) {
        const blob = await _zipFile.files[zipPath].async('blob');
        const ext  = zipPath.split('.').pop().toLowerCase();
        return new File([blob], zipPath.split('/').pop(), { type: mimeForVideoExt(ext) });
      }
    }

    if (identifier) {
      for (const [key, zipPath] of _videoIndex) {
        if (key.includes(identifier.toLowerCase()) || identifier.toLowerCase().includes(key)) {
          const blob = await _zipFile.files[zipPath].async('blob');
          const ext  = zipPath.split('.').pop().toLowerCase();
          return new File([blob], zipPath.split('/').pop(), { type: mimeForVideoExt(ext) });
        }
      }
    }

    return null;
  }

  function mimeForVideoExt(ext) {
    return { mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v',
             avi: 'video/x-msvideo' }[ext] || 'video/mp4';
  }

  // ══════════════════════════════════
  //  照片壓縮（目標 ≤1MB，匯入專用）
  // ══════════════════════════════════
  async function compressForImport(file) {
    const TARGET = 1 * 1024 * 1024;
    if (file.size <= TARGET) return file;

    const url = URL.createObjectURL(file);
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = async () => {
        URL.revokeObjectURL(url);
        const steps = [
          { maxW: 1920, quality: 0.85 },
          { maxW: 1280, quality: 0.82 },
          { maxW: 960,  quality: 0.78 },
          { maxW: 640,  quality: 0.75 },
          { maxW: 640,  quality: 0.60 },
        ];
        const canvas = document.createElement('canvas');
        const ctx    = canvas.getContext('2d');
        for (const step of steps) {
          const w = Math.min(img.naturalWidth, step.maxW);
          const h = Math.round(img.naturalHeight * (w / img.naturalWidth));
          canvas.width  = w;
          canvas.height = h;
          ctx.drawImage(img, 0, 0, w, h);
          const blob = await new Promise(r => canvas.toBlob(r, 'image/webp', step.quality));
          if (blob && blob.size <= TARGET) {
            const name = file.name.replace(/\.[^.]+$/, '.webp');
            resolve(new File([blob], name, { type: 'image/webp' }));
            return;
          }
        }
        resolve(file); // 壓不下去就用原檔
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    });
  }

  // ══════════════════════════════════
  //  Lifelog 備份格式 → 轉成上面 Day One 流程吃的資料形狀
  //  （備份 zip 內：notes.data / medias.data / comments.data / tags.data 都是 JSON，
  //    照片放在 image/ 資料夾；文字是 Quill Delta 富文本，時間戳是微秒）
  //  轉完之後重複偵測、照片壓縮上傳、進度、完成畫面全部沿用 Day One 那一套
  // ══════════════════════════════════

  // 各種 id 是 18 位數字，超過 JS 安全整數範圍（2^53），直接 JSON.parse 會被吃掉末幾位、
  // 導致日記跟照片/留言對不起來 → 先把這些 id 包成字串再解析
  function parseLifelogJSON(text) {
    return JSON.parse(
      text
        .replace(/"(id|noteID|parentID|commentID)"\s*:\s*(\d{15,})/g, '"$1":"$2"')
        .replace(/"tags"\s*:\s*\[([^\]]*)\]/g, (m, inner) => '"tags":[' + inner.replace(/\d{15,}/g, '"$&"') + ']')
    );
  }

  // Lifelog 的段落開頭如果剛好是 Markdown 語法字元（# > - 1.），轉成 Markdown 時要跳脫，不然會被誤判成標題/清單
  function escapeLineStart(s) {
    return s
      .replace(/^(#{1,6})(\s)/, '\\$1$2')
      .replace(/^>/, '\\>')
      .replace(/^([-+*])(\s)/, '\\$1$2')
      .replace(/^(\d+)([.)])(\s)/, '$1\\$2$3');
  }

  // 行內格式（粗體/斜體/刪除線/連結/程式碼）包上 Markdown 符號；
  // 前後空白要留在符號外面，不然 "**粗體 **" 不會被認成粗體
  function wrapInline(str, a) {
    const m = str.match(/^(\s*)([\s\S]*?)(\s*)$/);
    let core = m[2];
    if (!core) return str;
    if (a.code)   core = '`' + core + '`';
    if (a.bold)   core = '**' + core + '**';
    if (a.italic) core = '*' + core + '*';
    if (a.strike) core = '~~' + core + '~~';
    if (a.link)   core = '[' + core + '](' + a.link + ')';
    return m[1] + core + m[3];
  }

  // Quill Delta（JSON 字串）→ Markdown。顏色、對齊、底線、字級這類 Markdown 沒有的格式直接略過；
  // 段落之間空一行，跟 The Days 編輯器自己存出來的格式一致
  function deltaToMarkdown(deltaStr) {
    let ops;
    try { ops = JSON.parse(deltaStr); } catch { return ''; }
    if (!Array.isArray(ops)) return '';

    // 先切成一行一行：換行字元上的屬性（header/list…）代表「這一整行」的區塊格式
    const BLOCK_KEYS = ['header', 'list', 'blockquote', 'code-block', 'indent'];
    const lines = [];
    let cur = '';
    for (const op of ops) {
      if (typeof op.insert !== 'string') continue; // 內嵌物件（照片走 medias.data）略過
      const a = op.attributes || {};
      const block = {};
      for (const k of BLOCK_KEYS) if (a[k] != null) block[k] = a[k];
      const parts = op.insert.split('\n');
      parts.forEach((part, i) => {
        if (part) cur += wrapInline(part, a);
        if (i < parts.length - 1) { lines.push({ text: cur, block }); cur = ''; }
      });
    }
    if (cur) lines.push({ text: cur, block: {} });

    // 再組成區塊：連續的清單行/程式碼行合成同一塊，其餘每行各自一塊
    const chunks = [];
    let group = null;     // { type: 'list' | 'code', lines: [] }
    let counters = [];    // 有序清單各縮排層級目前數到幾
    let kinds = [];       // 各縮排層級目前是哪一種清單（bullet/ordered/…），換種類就要重新計數
    const flush = () => {
      if (!group) return;
      chunks.push(group.type === 'code'
        ? '```\n' + group.lines.join('\n') + '\n```'
        : group.lines.join('\n'));
      group = null;
      counters = [];
      kinds = [];
    };
    for (const { text, block } of lines) {
      if (block['code-block']) {
        if (group?.type !== 'code') { flush(); group = { type: 'code', lines: [] }; }
        group.lines.push(text);
        continue;
      }
      if (block.list) {
        const level = block.indent || 0;
        // 最外層從「有序」換成「無序」（或相反）＝ 另一份清單，分成獨立區塊，編號才不會接錯
        const switchedKind = group?.type === 'list' && level === 0 && kinds[0]
          && (kinds[0] === 'ordered') !== (block.list === 'ordered');
        if (group?.type !== 'list' || switchedKind) { flush(); group = { type: 'list', lines: [] }; }
        counters.length = kinds.length = level + 1;
        if (kinds[level] !== block.list) { kinds[level] = block.list; counters[level] = 0; }
        counters[level] = (counters[level] || 0) + 1;
        const mark = block.list === 'ordered'   ? `${counters[level]}. `
                   : block.list === 'checked'   ? '- [x] '
                   : block.list === 'unchecked' ? '- [ ] '
                   : '- ';
        // 子層縮排 4 格：「1. 」後面的內容從第 3 格開始，只縮 2 格會被當成同層而非子項目
        group.lines.push('    '.repeat(level) + mark + text.trim());
        continue;
      }
      flush();
      const t = text.trim();
      if (!t) continue; // 空白行不保留（段落之間本來就會空一行）
      if (block.header)          chunks.push('#'.repeat(Math.min(block.header, 6)) + ' ' + t);
      else if (block.blockquote) chunks.push('> ' + t);
      else                       chunks.push(escapeLineStart(t));
    }
    flush();
    return chunks.join('\n\n');
  }

  async function readLifelogTable(zip, prefix, name) {
    const f = zip.files[prefix + name];
    if (!f) return [];
    try {
      const data = parseLifelogJSON(await f.async('text'));
      return Array.isArray(data) ? data : [];
    } catch { return []; }
  }

  // 回傳 { entries, skippedDeleted, skippedEmpty, otherMedia }
  async function parseLifelog(zip, notesPath) {
    const prefix = notesPath.slice(0, notesPath.length - 'notes.data'.length);
    const [notes, medias, comments, tagRows] = await Promise.all(
      ['notes.data', 'medias.data', 'comments.data', 'tags.data'].map(n => readLifelogTable(zip, prefix, n))
    );

    const usToISO = (us) => new Date(us / 1000).toISOString(); // 微秒 → ISO
    const groupBy = (rows, key) => {
      const map = new Map();
      for (const r of rows) {
        if (!map.has(r[key])) map.set(r[key], []);
        map.get(r[key]).push(r);
      }
      return map;
    };

    const tagName = new Map(tagRows.filter(t => !t.deletedTime).map(t => [String(t.id), t.name]));
    // 附件：有 commentID 的是放在評論裡的，其餘屬於日記本身
    const liveMedias       = medias.filter(m => !m.deletedTime && m.noteID);
    const mediasByNote     = groupBy(liveMedias.filter(m => !m.commentID), 'noteID');
    const mediasByComment  = groupBy(liveMedias.filter(m => m.commentID), 'commentID');
    // type 0＝照片、1＝影片、3＝原況照片（照片＋幾秒小影片，subUrl 是那段影片）、5＝大頭貼（略過）
    const base = u => String(u || '').split('/').pop();
    const sortMedia = list => [...list].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0) || a.createTime - b.createTime);
    const toPhotos = list => sortMedia(list.filter(m => (m.type === 0 || m.type === 3) && m.url)).map(m => ({
      identifier: base(m.url),
      date: usToISO(m.createTime),
      ...(m.type === 3 && m.subUrl ? { live: base(m.subUrl) } : {}),
    }));
    const toVideos = list => sortMedia(list.filter(m => m.type === 1 && m.url)).map(m => ({ identifier: base(m.url) }));
    const isOther = m => ![0, 1, 3, 5].includes(m.type);
    const commentsByNote = groupBy(comments.filter(c => !c.deletedTime && c.noteID), 'noteID');

    const entries = [];
    let skippedDeleted = 0, skippedEmpty = 0, otherMedia = 0;

    // ── 日記串：串頭（isThreadHeader）在 Lifelog 裡通常只有一行標題（例如「民戲大冒險」），
    //    當成 The Days 日記串的「串名」；子篇用 parentID 指向串頭。
    //    串頭如果除了標題還寫了內文或附照片，就把它也當成串裡的一篇日記，內容不會漏掉。
    const liveNotes = notes.filter(n => !n.deletedTime);
    const liveIds   = new Set(liveNotes.map(n => n.id));
    const threads   = new Map();   // 串頭 note id → { id, title, created_at }
    const headerIsEntry = new Set();
    for (const h of liveNotes) {
      // 有子篇才算一條串（子篇全刪光的串頭，就當一般日記）
      if (!liveNotes.some(n => n.parentID === h.id)) continue;
      const md = deltaToMarkdown(h.content);
      const [firstLine, ...rest] = md.split('\n');
      const title = firstLine.replace(/^#{1,6}\s+/, '').replace(/[*_~`\\]/g, '').trim() || '未命名日記串';
      threads.set(h.id, { id: 'thll' + h.id, title: title.slice(0, 60), created_at: toLocal(usToISO(h.createTime)) });
      const hasMore = rest.join('\n').trim()
        || (mediasByNote.get(h.id) || []).some(m => [0, 1, 3].includes(m.type))
        || (commentsByNote.get(h.id) || []).length;
      // 沒標成串頭、卻有人回在它底下的一般日記，本身一定是一篇完整日記
      if (hasMore || !h.isThreadHeader) headerIsEntry.add(h.id);
    }

    for (const n of notes) {
      if (n.deletedTime) { skippedDeleted++; continue; }
      // 只有標題的串頭已經變成「串名」，不另外變成一篇日記
      if (threads.has(n.id) && !headerIsEntry.has(n.id)) continue;

      const text = deltaToMarkdown(n.content);

      // 評論 → The Days 的評論區（不再接在內文後面）；id 固定，重複匯入不會重複
      const comments = (commentsByNote.get(n.id) || [])
        .sort((a, b) => a.createTime - b.createTime)
        .map(c => {
          const content = deltaToMarkdown(c.content);
          const cm = mediasByComment.get(c.id) || [];
          otherMedia += cm.filter(isOther).length;
          return {
            id: 'll' + c.id,
            content,
            created_at: toLocal(usToISO(c.createTime)),
            updated_at: toLocal(usToISO(c.updateTime || c.createTime)),
            srcHash: textHash(content),
            srcPhotos: toPhotos(cm),   // 評論的附件：匯入時才上傳，換成 photos/videos
            srcVideos: toVideos(cm),
          };
        })
        .filter(c => c.content.trim() || c.srcPhotos.length || c.srcVideos.length);

      // 屬於哪個串：子篇看 parentID，有內容的串頭就是自己
      const threadKey = threads.has(n.id) ? n.id
                      : (n.parentID && liveIds.has(n.parentID) && threads.has(n.parentID)) ? n.parentID
                      : null;

      // 照片（含原況照片）、影片；語音等其他類型目前不支援，只計數提醒
      const noteMedias = mediasByNote.get(n.id) || [];
      const photos = toPhotos(noteMedias);
      const videos = toVideos(noteMedias);
      otherMedia += noteMedias.filter(isOther).length;

      if (!text.trim() && !photos.length && !videos.length && !comments.length) { skippedEmpty++; continue; }

      // 地點：address 是「新北市-淡水區-竿蓁里」這種用連字號分層的字串
      let location = null;
      try {
        const l = typeof n.location === 'string' ? JSON.parse(n.location) : n.location;
        if (l) {
          const addr = String(l.address || '').split('-').map(s => s.trim()).filter(Boolean).join('');
          if (addr) location = { placeName: addr, latitude: l.latitude, longitude: l.longitude };
        }
      } catch { /* 地點格式怪就不帶，不影響日記本身 */ }

      entries.push({
        uuid:         'll' + n.id,            // 固定的 ID：同一份備份匯入兩次不會重複
        creationDate: usToISO(n.createTime),
        modifiedDate: usToISO(n.updateTime || n.createTime),
        text,
        photos,
        videos,
        tags: (Array.isArray(n.tags) ? n.tags : []).map(id => tagName.get(String(id))).filter(Boolean),
        location,
        comments,
        thread: threadKey ? threads.get(threadKey) : null,
        srcHash: textHash(text.trim()),
      });
    }

    // 重新匯入時比對用：在 Lifelog 被刪掉的日記和評論
    const deletedEntryIds = notes.filter(n => n.deletedTime).map(n => entryIdFor('ll' + n.id));
    const deletedComments = comments.filter(c => c.deletedTime && c.noteID)
      .map(c => ({ entryId: entryIdFor('ll' + c.noteID), commentId: 'll' + c.id }));
    const threadList = [...threads.values()];

    const threadCount  = new Set(entries.filter(e => e.thread).map(e => e.thread.id)).size;
    const commentCount = entries.reduce((n, e) => n + e.comments.length, 0);
    return { entries, skippedDeleted, skippedEmpty, otherMedia, threadCount, commentCount, deletedEntryIds, deletedComments, threadList };
  }

  // ══════════════════════════════════
  //  步驟切換
  // ══════════════════════════════════
  function goStep(n) {
    for (let i = 1; i <= 4; i++) {
      const el = document.getElementById(`import-step-${i}`);
      if (el) el.classList.toggle('hidden', i !== n);
    }
  }

  // ══════════════════════════════════
  //  Modal 開 / 關
  // ══════════════════════════════════
  function openImportModal() {
    _parsedEntries = [];
    _source = 'dayone';
    _lifelogInfo = null;
    _importState = null;
    _plan = null;
    _decisions = new Set();
    _zipFile = null;
    _photoIndex = null;
    _videoIndex = null;
    document.getElementById('import-file-input').value = '';
    document.getElementById('import-analyzing').classList.add('hidden');
    document.querySelector('.import-file-btn').style.opacity = '';
    goStep(1);
    document.getElementById('import-modal').classList.remove('hidden');
  }

  function closeImportModal() {
    document.getElementById('import-modal').classList.add('hidden');
  }

  // ══════════════════════════════════
  //  事件綁定
  // ══════════════════════════════════
  document.addEventListener('DOMContentLoaded', () => {
    // 開啟匯入 Modal（設定選單）
    document.getElementById('import-btn').addEventListener('click', () => {
      document.getElementById('settings-menu').classList.add('hidden');
      openImportModal();
    });

    // 選擇檔案後觸發解析
    document.getElementById('import-file-input').addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file) handleFileSelect(file);
      e.target.value = '';  // 允許重複選同一檔
    });

    // 返回重選（步驟 2 → 1）
    document.getElementById('import-back-btn').addEventListener('click', () => {
      _parsedEntries = [];
      _zipFile = null;
      _photoIndex = null;
    _videoIndex = null;
      document.getElementById('import-file-input').value = '';
      goStep(1);
    });

    // 開始匯入（步驟 2 → 3）
    document.getElementById('import-start-btn').addEventListener('click', runImport);

    // 完成（步驟 4）：關閉 Modal
    document.getElementById('import-done-btn').addEventListener('click', () => {
      closeImportModal();
    });

    // 點 backdrop 關閉（步驟 3 匯入中不可關閉）
    // 用 stopImmediatePropagation 防止 app.js 的通用處理器覆蓋
    document.getElementById('import-modal').querySelector('.modal-backdrop')
      .addEventListener('click', (e) => {
        e.stopImmediatePropagation();
        if (!document.getElementById('import-step-3').classList.contains('hidden')) return;
        closeImportModal();
      });

    // modal-close ✕ 按鈕（步驟 3 除外）
    document.getElementById('import-modal').querySelector('.modal-close')
      .addEventListener('click', (e) => {
        e.stopImmediatePropagation();
        if (!document.getElementById('import-step-3').classList.contains('hidden')) return;
        closeImportModal();
      });
  });

  return { openImportModal, closeImportModal };
})();
