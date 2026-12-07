// ── Day One 匯入模組 ──
const DayOneImport = (() => {

  let _parsedEntries = [];  // 解析後備匯入的 entries
  let _zipFile = null;      // JSZip 物件
  let _photoIndex = null;   // Map: 正規化key → zip路徑（parseZip 時一次建好）
  let _videoIndex = null;   // Map: 正規化key → zip路徑（影片，跟 _photoIndex 同一套邏輯）
  let _source = 'dayone';   // 'dayone' | 'lifelog'：目前選的備份是哪個 App 匯出的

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
      if (_source === 'lifelog') {
        // Lifelog 備份裡還有大頭貼之類沒被日記引用的圖，只算日記真的用到、且找得到檔案的
        zipImageCount = allEntries.reduce(
          (n, e) => n + e.photos.filter(p => _photoIndex.has(p.identifier.toLowerCase())).length, 0);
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
      const zipVideoCount = new Set(_videoIndex.values()).size;

      // 計算 JSON 記錄的照片/影片數
      const totalPhotos = allEntries.reduce((sum, e) => sum + (e.photos?.length || 0), 0);
      const totalVideos = allEntries.reduce((sum, e) => sum + (e.videos?.length || 0), 0);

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
          sourceHint += `<div class="import-photo-hint warn">⚠️ 有 ${lifelogInfo.otherMedia} 個影片／語音附件，目前不支援匯入（文字與照片不受影響）</div>`;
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
        ${photoHint}
        ${videoHint}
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
    goStep(3);

    const total = _parsedEntries.length;
    let done = 0, newCount = 0, photoOnly = 0, photoMissing = 0, extrasCount = 0, errors = 0;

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
        else if (result === 'extras')     extrasCount++;

        done++;
        setProgress(`處理中… ${done} / ${total}`);
      } catch (err) {
        console.error('[Import] 失敗:', err, e);
        errors++;
        done++;
        setProgress(`處理中… ${done} / ${total}（${errors} 筆錯誤）`);
      }
    }

    // 批次儲存最終索引
    try {
      await EntryManager.saveCurrentIndex();
    } catch (err) {
      console.error('[Import] 儲存索引失敗:', err);
    }

    // 重新整理視圖
    App.refreshCurrentView();

    // 顯示完成
    const lines = [];
    if (newCount > 0)      lines.push(`新增 ${newCount} 篇日記`);
    if (photoOnly > 0)     lines.push(`補充 ${photoOnly} 篇的照片／影片`);
    if (extrasCount > 0)   lines.push(`補上 ${extrasCount} 篇的評論／日記串`);
    if (errors > 0)        lines.push(`${errors} 篇發生錯誤`);

    let doneText = lines.length ? lines.join('、') + ' 🎉' : '沒有需要更新的內容';
    if (photoMissing > 0) {
      doneText += _source === 'lifelog'
        ? `\n\n⚠️ 有 ${photoMissing} 篇日記在 ZIP 中找不到對應的照片檔案。\n請確認備份 ZIP 沒有被手動修改或移動過檔案。`
        : `\n\n⚠️ 有 ${photoMissing} 篇日記在 ZIP 中找不到對應的照片或影片檔案。\n請重新從 Day One 匯出，並確認有勾選「包含照片」與「包含影片」。`;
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

      // 之前匯入過、但當時還沒有評論／日記串功能的話，補上去（不覆蓋殿下自己後來改的）
      let addedExtras = false;
      if (dayOneEntry.comments?.length || dayOneEntry.thread) {
        if (dayOneEntry.thread) EntryManager.addImportedThread(dayOneEntry.thread);
        addedExtras = await EntryManager.addImportedExtras(id, {
          comments: dayOneEntry.comments || [],
          thread_id: dayOneEntry.thread?.id || null,
        });
      }

      if (addedCount > 0) return 'photo-only';
      if (missingSomething) return 'no-photos';
      if (addedExtras) return 'extras';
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
    if (dayOneEntry.comments?.length) entry.comments = dayOneEntry.comments;
    if (dayOneEntry.thread) {
      entry.thread_id = dayOneEntry.thread.id;
      EntryManager.addImportedThread(dayOneEntry.thread);
    }

    await EntryManager.addEntry(entry);
    return 'new';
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
          photos.push({
            drive_file_id: driveId,
            filename: file.name,
            taken_at: p.date ? toLocal(p.date) : null,
          });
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
          videos.push({ drive_file_id: driveId, filename: file.name });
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
        .replace(/"(id|noteID|parentID)"\s*:\s*(\d{15,})/g, '"$1":"$2"')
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
    const mediasByNote   = groupBy(medias.filter(m => !m.deletedTime && m.noteID), 'noteID');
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
        || (mediasByNote.get(h.id) || []).some(m => m.type === 0)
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
        .map(c => ({
          id: 'll' + c.id,
          content: deltaToMarkdown(c.content),
          created_at: toLocal(usToISO(c.createTime)),
          updated_at: toLocal(usToISO(c.updateTime || c.createTime)),
        }))
        .filter(c => c.content.trim());

      // 屬於哪個串：子篇看 parentID，有內容的串頭就是自己
      const threadKey = threads.has(n.id) ? n.id
                      : (n.parentID && liveIds.has(n.parentID) && threads.has(n.parentID)) ? n.parentID
                      : null;

      // 照片（type 0）。type 5 是大頭貼，其他類型（影片/語音）目前不支援，只計數提醒
      const noteMedias = mediasByNote.get(n.id) || [];
      const photos = noteMedias
        .filter(m => m.type === 0 && m.url)
        .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0) || a.createTime - b.createTime)
        .map(m => ({ identifier: m.url.split('/').pop(), date: usToISO(m.createTime) }));
      otherMedia += noteMedias.filter(m => m.type !== 0 && m.type !== 5).length;

      if (!text.trim() && !photos.length && !comments.length) { skippedEmpty++; continue; }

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
        videos: [],
        tags: (Array.isArray(n.tags) ? n.tags : []).map(id => tagName.get(String(id))).filter(Boolean),
        location,
        comments,
        thread: threadKey ? threads.get(threadKey) : null,
      });
    }

    const threadCount  = new Set(entries.filter(e => e.thread).map(e => e.thread.id)).size;
    const commentCount = entries.reduce((n, e) => n + e.comments.length, 0);
    return { entries, skippedDeleted, skippedEmpty, otherMedia, threadCount, commentCount };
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
