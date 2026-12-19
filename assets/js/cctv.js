/* ==========================================================================
   CCTV Bandwidth & Storage Calculator — calculation engine + UI
   ========================================================================== */
(function () {
  'use strict';

  /* ------------------------------------------------------------------------
     Configuration
     ------------------------------------------------------------------------ */
  const API_KEY_STORAGE = 'cctv_gemini_api_key';
  const GEMINI_MODEL = 'gemini-3-flash-preview';

  // PDF.js (~1 MB with its worker) is only downloaded when a PDF actually
  // has to be read locally — not on every page visit.
  const PDFJS_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
  const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  const STANDARD_RESOLUTIONS = [
    { label: '12MP', width: 4000, height: 3000 },
    { label: '8MP / 4K', width: 3840, height: 2160 },
    { label: '6MP', width: 3072, height: 2048 },
    { label: '5MP', width: 2592, height: 1944 },
    { label: '4MP', width: 2560, height: 1440 },
    { label: '3MP', width: 2048, height: 1536 },
    { label: '2MP / 1080p', width: 1920, height: 1080 },
    { label: '1.3MP', width: 1280, height: 960 },
    { label: '1MP / 720p', width: 1280, height: 720 },
    { label: 'D1', width: 704, height: 576 }
  ];

  const EXAMPLES = {
    axis: {
      model: 'Axis P3265-LVE',
      manufacturer: 'Axis',
      maxWidth: 1920,
      maxHeight: 1080,
      fps: 25,
      supportsH265: true,
      hasSmartCompression: true,
      smartName: 'Zipstream',
      sensorTier: 'premium',
      sensorLabel: '1/2.8" Lightfinder 2.0',
      minBitrateMbps: null,
      maxBitrateMbps: 16,
      confidenceNote: '',
      sourceLabel: 'נתוני דוגמה'
    },
    hikvision: {
      model: 'Hikvision DS-2CD2347G2-LU (ColorVu)',
      manufacturer: 'Hikvision',
      maxWidth: 2688,
      maxHeight: 1520,
      fps: 25,
      supportsH265: true,
      hasSmartCompression: true,
      smartName: 'H.265+',
      sensorTier: 'premium',
      sensorLabel: '1/1.8" CMOS',
      minBitrateMbps: null,
      maxBitrateMbps: 16,
      confidenceNote: '',
      sourceLabel: 'נתוני דוגמה'
    },
    hanwha: {
      model: 'Hanwha XNO-8083R (6MP)',
      manufacturer: 'Hanwha Vision',
      maxWidth: 3328,
      maxHeight: 1872,
      fps: 25,
      supportsH265: true,
      hasSmartCompression: true,
      smartName: 'WiseStream III',
      sensorTier: 'premium',
      sensorLabel: '1/1.8" CMOS',
      minBitrateMbps: null,
      maxBitrateMbps: 20,
      confidenceNote: '',
      sourceLabel: 'נתוני דוגמה'
    }
  };

  const SCENES = [
    { id: 'quiet',  title: 'שקט',   subtitle: 'מסדרון / משרד / מחסן',      kScene: 0.65, kSmart: 0.55, recommended: false },
    { id: 'medium', title: 'בינוני', subtitle: 'חניון / רחוב / פארק',       kScene: 1.00, kSmart: 0.72, recommended: true },
    { id: 'busy',   title: 'עמוס',  subtitle: 'כביש ראשי / כיכר / צמחייה', kScene: 1.50, kSmart: 0.90, recommended: false }
  ];

  // H.265 saves ~35% over plain H.264. When a smart codec is already active,
  // both remove much of the same redundancy, so the extra H.265 saving shrinks.
  const CODEC_FACTOR = { 'H.264': 1.00, 'H.265': 0.65 };
  const CODEC_FACTOR_WITH_SMART = { 'H.264': 1.00, 'H.265': 0.75 };
  const NIGHT_FACTOR = { premium: 1.20, standard: 1.40, basic: 1.70 };
  // Smart codecs suppress low-light noise (Axis reports very large Zipstream
  // savings in dark scenes), so only half of the night increase remains.
  const SMART_NIGHT_SHARE = 0.5;
  // Bitrate grows slower than pixel count: larger frames compress better per pixel.
  const REF_PIXELS = 1920 * 1080;
  const REF_MBPS = (REF_PIXELS * 25 * 0.065) / 1_000_000; // 1080p, 25 fps, H.264, medium scene
  const PIXEL_EXPONENT = 0.8;
  const SENSOR_TIER_HEB = { premium: 'פרימיום', standard: 'סטנדרטי', basic: 'בסיסי' };

  const KNOWN_BRANDS = ['Axis', 'Hikvision', 'Hanwha', 'Wisenet', 'Dahua', 'Provision-ISR', 'Provision', 'Uniview', 'UNV', 'Bosch', 'Avigilon', 'Pelco', 'Vivotek', 'Ubiquiti', 'Reolink'];
  // Pre-compiled once instead of building 2 new RegExp objects per brand on every parse
  const BRAND_PATTERNS = KNOWN_BRANDS.map(b => ({ name: b, word: new RegExp(`\\b${b}\\b`, 'i'), loose: new RegExp(b, 'i') }));

  /* ------------------------------------------------------------------------
     State
     ------------------------------------------------------------------------ */
  let currentSpec = null;
  let selectedWidth = 1920;
  let selectedHeight = 1080;
  let selectedCodec = 'H.264'; // always default to H.264
  let activeSceneId = 'medium';
  let cameraCount = 1;
  let retentionDays = 30;
  let nightHours = 12;       // hours per day the camera runs in night/IR mode
  let recordingPercent = 100; // 100 = continuous; lower = motion/event recording

  /* ------------------------------------------------------------------------
     DOM references (looked up once)
     ------------------------------------------------------------------------ */
  const $ = id => document.getElementById(id);
  const dom = {
    uploadView: $('uploadView'),
    loadingView: $('loadingView'),
    summaryView: $('summaryView'),
    loadingTitle: $('loadingTitle'),
    loadingSubtext: $('loadingSubtext'),

    banner: $('messageBanner'),
    bannerText: $('messageBannerText'),
    bannerClose: $('messageClose'),

    dropZone: $('dropZone'),
    fileInput: $('fileInput'),
    toggleTextBtn: $('toggleTextModeBtn'),
    pasteBox: $('pasteAreaBox'),
    specTextInput: $('specTextInput'),
    analyzeTextBtn: $('analyzeTextBtn'),

    apiBtn: $('openApiModalBtn'),
    apiDot: $('apiKeyDot'),
    apiModal: $('apiModal'),
    apiKeyInput: $('apiKeyInput'),
    apiModalClose: $('apiModalClose'),
    apiKeyCancel: $('apiKeyCancel'),
    apiKeySave: $('apiKeySave'),
    apiKeyClear: $('apiKeyClear'),

    modelName: $('summaryModelName'),
    sourceTag: $('summarySourceTag'),
    specPills: $('specPillsRow'),
    confidenceNote: $('confidenceNoteLine'),
    resetBtn: $('resetBtn'),
    printBtn: $('printBtn'),

    resolutionSelect: $('resolutionSelect'),
    printResolution: $('printResolution'),
    codecBtns: [$('codecBtnH264'), $('codecBtnH265')],
    h265Warning: $('h265WarningNote'),
    printCodec: $('printCodec'),
    cameraCountInput: $('cameraCountInput'),
    printCamCount: $('printCamCount'),
    retentionDaysInput: $('retentionDaysInput'),
    printRetentionDays: $('printRetentionDays'),

    kpiSceneBadge: $('kpiActiveSceneBadge'),
    kpiAvgValue: $('kpiAvgValue'),
    kpiAvgSubtext: $('kpiAvgSubtext'),
    kpiPeakValue: $('kpiPeakValue'),
    kpiPeakSubtext: $('kpiPeakSubtext'),
    kpiStorageTitle: $('kpiStorageTitle'),
    kpiStorageValue: $('kpiStorageValue'),
    kpiStorageUnit: $('kpiStorageUnit'),
    kpiStorageSubtext: $('kpiStorageSubtext'),

    tableStorageHeader: $('tableStorageHeader'),
    scenarioBody: $('scenarioTableBody'),

    editModel: $('editModel'),
    editFps: $('editFps'),
    editSensorTier: $('editSensorTier'),
    editMaxBitrate: $('editMaxBitrate'),
    editNightHours: $('editNightHours'),
    editRecordPercent: $('editRecordPercent'),
    editSmartToggle: $('editSmartToggle'),
    editSmartName: $('editSmartName')
  };

  /* ------------------------------------------------------------------------
     Views & messages
     ------------------------------------------------------------------------ */
  function showView(name) {
    dom.uploadView.hidden = name !== 'upload';
    dom.loadingView.hidden = name !== 'loading';
    dom.summaryView.hidden = name !== 'summary';
    window.scrollTo({ top: 0 });
  }

  const BANNER_CLASS = { error: 'alert-danger', warning: 'alert-warn', success: 'alert-ok', info: 'alert-info' };

  function showMessage(text, type = 'info') {
    dom.banner.className = `alert banner no-print ${BANNER_CLASS[type] || BANNER_CLASS.info}`;
    dom.bannerText.textContent = text;
    dom.banner.hidden = false;
  }

  function hideMessage() {
    dom.banner.hidden = true;
  }

  function togglePasteArea() {
    const willShow = dom.pasteBox.hidden;
    dom.pasteBox.hidden = !willShow;
    dom.toggleTextBtn.setAttribute('aria-expanded', String(willShow));
    if (willShow) dom.specTextInput.focus();
  }

  function resetToUpload() {
    hideMessage();
    dom.fileInput.value = '';
    showView('upload');
  }

  /* ------------------------------------------------------------------------
     API key (localStorage)
     ------------------------------------------------------------------------ */
  function getSavedApiKey() {
    try { return localStorage.getItem(API_KEY_STORAGE) || ''; } catch (e) { return ''; }
  }

  function updateApiKeyIndicator() {
    dom.apiDot.hidden = !getSavedApiKey();
  }

  function openApiModal() {
    dom.apiKeyInput.value = getSavedApiKey();
    if (typeof dom.apiModal.showModal === 'function') dom.apiModal.showModal();
    else dom.apiModal.setAttribute('open', '');
    dom.apiKeyInput.focus();
  }

  function closeApiModal() {
    if (typeof dom.apiModal.close === 'function') dom.apiModal.close();
    else dom.apiModal.removeAttribute('open');
  }

  function saveApiKey() {
    const key = dom.apiKeyInput.value.trim();
    try {
      if (key) localStorage.setItem(API_KEY_STORAGE, key);
      else localStorage.removeItem(API_KEY_STORAGE);
    } catch (e) { /* storage unavailable */ }
    updateApiKeyIndicator();
    closeApiModal();
    showMessage(key ? 'מפתח ה-API נשמר בדפדפן.' : 'מפתח ה-API הוסר.', 'success');
  }

  function clearApiKey() {
    try { localStorage.removeItem(API_KEY_STORAGE); } catch (e) { /* storage unavailable */ }
    dom.apiKeyInput.value = '';
    updateApiKeyIndicator();
    closeApiModal();
    showMessage('מפתח ה-API נמחק.', 'info');
  }

  /* ------------------------------------------------------------------------
     Engineering calculation model (BPP-based — unchanged formulas)
     ------------------------------------------------------------------------ */
  function formatMpLabel(w, h) {
    const mp = (w * h) / 1_000_000;
    if (mp < 0.6) return 'D1';
    return `${mp >= 2 ? Math.round(mp) : mp.toFixed(1)}MP`;
  }

  function populateResolutionDropdown(maxW, maxH) {
    const maxPixels = maxW * maxH;
    const options = [{ value: `${maxW}x${maxH}`, text: `${formatMpLabel(maxW, maxH)} – ${maxW}×${maxH} (מקסימום)` }];

    for (const res of STANDARD_RESOLUTIONS) {
      // Strictly smaller than the max and not within ~5% of it
      if (res.width * res.height < maxPixels * 0.95) {
        options.push({ value: `${res.width}x${res.height}`, text: `${res.label} – ${res.width}×${res.height}` });
      }
    }

    dom.resolutionSelect.innerHTML = options.map(o => `<option value="${o.value}">${o.text}</option>`).join('');
    dom.resolutionSelect.value = `${maxW}x${maxH}`;
  }

  function applyLoadedSpec(spec) {
    currentSpec = spec;
    selectedWidth = Math.max(320, Number(spec.maxWidth) || 1920);
    selectedHeight = Math.max(240, Number(spec.maxHeight) || 1080);
    selectedCodec = 'H.264';
    activeSceneId = 'medium';
    cameraCount = 1;
    retentionDays = 30;

    populateResolutionDropdown(selectedWidth, selectedHeight);
    syncEditInputs();
    renderSummary();
    showView('summary');
  }

  function calculateScene(spec, scene) {
    const W = Math.max(320, Number(selectedWidth) || 1920);
    const H = Math.max(240, Number(selectedHeight) || 1080);
    const fps = Math.max(1, Math.min(60, Number(spec.fps) || 25));

    const base = REF_MBPS * Math.pow((W * H) / REF_PIXELS, PIXEL_EXPONENT);
    const fpsFactor = Math.pow(fps / 25, 0.65);
    const smart = Boolean(spec.hasSmartCompression);
    const kCodec = (smart ? CODEC_FACTOR_WITH_SMART : CODEC_FACTOR)[selectedCodec] || 1.00;
    const kSmart = smart ? scene.kSmart : 1.00;
    const kNightRaw = NIGHT_FACTOR[spec.sensorTier] || 1.40;
    const kNight = smart ? 1 + (kNightRaw - 1) * SMART_NIGHT_SHARE : kNightRaw;

    let dayMbps = base * fpsFactor * kCodec * kSmart * scene.kScene;
    let nightMbps = dayMbps * kNight;

    // Clamp to datasheet bitrate bounds if specified
    const minCap = Number(spec.minBitrateMbps);
    const maxCap = Number(spec.maxBitrateMbps);
    if (minCap > 0) {
      dayMbps = Math.max(dayMbps, minCap);
      nightMbps = Math.max(nightMbps, minCap);
    }
    if (maxCap > 0) {
      dayMbps = Math.min(dayMbps, maxCap);
      nightMbps = Math.min(nightMbps, maxCap);
    }

    const nightShare = Math.max(0, Math.min(24, nightHours)) / 24;
    const avg24hMbps = dayMbps * (1 - nightShare) + nightMbps * nightShare;
    const subStreamMbps = Math.min(0.5, avg24hMbps * 0.35);
    const peakNetMbps = (Math.max(dayMbps, nightMbps) * 1.6 + subStreamMbps) * 1.12;
    // Mbps × 86,400 s ÷ 8 ÷ 1,000 = 10.8 GB per day, scaled by the share of time recorded
    const storagePerDayGB = avg24hMbps * 10.8 * (Math.max(1, Math.min(100, recordingPercent)) / 100);

    return { dayMbps, nightMbps, avg24hMbps, peakNetMbps, storagePerDayGB };
  }

  function formatMbps(val) {
    if (val >= 100) return val.toFixed(0);
    if (val >= 10) return val.toFixed(1);
    return val.toFixed(2);
  }

  function formatStorageParts(totalGB) {
    if (totalGB >= 1000) {
      const tb = totalGB / 1000;
      return { value: tb >= 100 ? tb.toFixed(0) : tb >= 10 ? tb.toFixed(1) : tb.toFixed(2), unit: 'TB' };
    }
    return { value: totalGB >= 100 ? Math.round(totalGB).toString() : totalGB.toFixed(1), unit: 'GB' };
  }

  function formatStorageInline(totalGB) {
    const p = formatStorageParts(totalGB);
    return `${p.value} ${p.unit}`;
  }

  // Keep "number + Latin unit" together in the right order inside Hebrew sentences
  const ltr = s => `<span dir="ltr">${s}</span>`;

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  }

  /* ------------------------------------------------------------------------
     Render results
     ------------------------------------------------------------------------ */
  function renderSummary() {
    if (!currentSpec) return;
    const spec = currentSpec;

    const fullTitle = spec.manufacturer && !String(spec.model).toLowerCase().includes(spec.manufacturer.toLowerCase())
      ? `${spec.manufacturer} ${spec.model}`
      : spec.model;

    dom.modelName.textContent = fullTitle;
    dom.sourceTag.textContent = spec.sourceLabel || '';
    dom.sourceTag.hidden = !spec.sourceLabel;

    // Detected-spec pills
    const smartText = spec.hasSmartCompression
      ? (spec.smartName && spec.smartName !== 'ללא' ? spec.smartName : 'דחיסה חכמה')
      : null;
    const sensorText = spec.sensorLabel
      ? `חיישן ${spec.sensorLabel}`
      : `חיישן ${SENSOR_TIER_HEB[spec.sensorTier] || 'סטנדרטי'}`;

    const pills = [
      `מקסימום: ${formatMpLabel(spec.maxWidth, spec.maxHeight)} (${spec.maxWidth}×${spec.maxHeight})`,
      `${spec.fps} FPS`,
      sensorText
    ];
    if (smartText) pills.push(smartText);
    if (spec.maxBitrateMbps > 0) pills.push(`תקרה: ${spec.maxBitrateMbps} Mbps`);
    dom.specPills.innerHTML = pills.map(p => `<span class="spec-pill">${escapeHtml(p)}</span>`).join('');

    dom.confidenceNote.textContent = spec.confidenceNote || '';
    dom.confidenceNote.hidden = !spec.confidenceNote;

    // Controls
    const opt = dom.resolutionSelect.options[dom.resolutionSelect.selectedIndex];
    dom.printResolution.textContent = opt ? opt.text : `${selectedWidth}×${selectedHeight}`;
    dom.printCodec.textContent = selectedCodec;
    dom.cameraCountInput.value = cameraCount;
    dom.printCamCount.textContent = cameraCount;
    dom.retentionDaysInput.value = retentionDays;
    dom.printRetentionDays.textContent = `${retentionDays} ימים`;
    for (const btn of dom.codecBtns) btn.setAttribute('aria-pressed', String(btn.dataset.codec === selectedCodec));
    dom.h265Warning.hidden = !(selectedCodec === 'H.265' && spec.supportsH265 === false);

    // Compute all three scenes
    const results = SCENES.map(scene => ({ scene, m: calculateScene(spec, scene) }));
    const active = results.find(r => r.scene.id === activeSceneId) || results[1];
    const a = active.m;

    const totalAvg = a.avg24hMbps * cameraCount;
    const totalDay = a.dayMbps * cameraCount;
    const totalNight = a.nightMbps * cameraCount;
    const totalPeak = a.peakNetMbps * cameraCount;
    const recommendedLink = Math.ceil(totalPeak / 0.7);
    const totalDayGB = a.storagePerDayGB * cameraCount;
    const totalPeriodGB = totalDayGB * retentionDays;

    dom.kpiSceneBadge.textContent = `אתר ${active.scene.title}`;
    dom.kpiAvgValue.textContent = formatMbps(totalAvg);
    dom.kpiAvgSubtext.innerHTML = cameraCount > 1
      ? `${ltr(`${formatMbps(a.avg24hMbps)} Mbps`)} למצלמה • יום ${formatMbps(totalDay)} / לילה ${formatMbps(totalNight)}`
      : `ביום ${ltr(`${formatMbps(totalDay)} Mbps`)} • בלילה ${ltr(`${formatMbps(totalNight)} Mbps`)}`;

    dom.kpiPeakValue.textContent = formatMbps(totalPeak);
    dom.kpiPeakSubtext.innerHTML = `מומלץ קו תקשורת של לפחות ${ltr(`${recommendedLink} Mbps`)}`;

    const storage = formatStorageParts(totalPeriodGB);
    dom.kpiStorageTitle.textContent = `נפח אחסון ל-${retentionDays} ימים`;
    dom.kpiStorageValue.textContent = storage.value;
    dom.kpiStorageUnit.textContent = storage.unit;
    dom.kpiStorageSubtext.innerHTML = cameraCount > 1
      ? `${ltr(formatStorageInline(totalDayGB))} ליום (לכל ${cameraCount} המצלמות)`
      : `${ltr(formatStorageInline(totalDayGB))} ליום`;

    // Scenario table (row clicks are delegated on <tbody>, wired once at init)
    dom.tableStorageHeader.textContent = `אחסון ל-${retentionDays} ימים`;
    dom.scenarioBody.innerHTML = results.map(({ scene, m }) => {
      const isSelected = scene.id === activeSceneId;
      const badge = scene.recommended ? ' <span class="pill pill-blue" style="margin-inline-start:6px">ברירת מחדל</span>' : '';
      return `
        <tr data-scene="${scene.id}" class="${isSelected ? 'is-active' : ''}" tabindex="0" aria-selected="${isSelected}">
          <td>
            <span class="radio-dot" aria-hidden="true"></span><span class="cell-main">${scene.title}</span>${badge}
            <span class="cell-sub">${scene.subtitle}</span>
          </td>
          <td>
            <span class="cell-main" dir="ltr">${formatMbps(m.avg24hMbps * cameraCount)} Mbps</span>
            <span class="cell-sub" dir="ltr">${formatMbps(m.dayMbps * cameraCount)} / ${formatMbps(m.nightMbps * cameraCount)}</span>
          </td>
          <td><span class="cell-main" dir="ltr" style="color:var(--accent-ink)">${formatMbps(m.peakNetMbps * cameraCount)} Mbps</span></td>
          <td>
            <span class="cell-main" dir="ltr">${formatStorageInline(m.storagePerDayGB * cameraCount * retentionDays)}</span>
            <span class="cell-sub">${ltr(formatStorageInline(m.storagePerDayGB * cameraCount))} ליום</span>
          </td>
        </tr>`;
    }).join('');
  }

  function syncEditInputs() {
    if (!currentSpec) return;
    dom.editModel.value = currentSpec.model || '';
    dom.editFps.value = currentSpec.fps || 25;
    dom.editSensorTier.value = currentSpec.sensorTier || 'standard';
    dom.editMaxBitrate.value = currentSpec.maxBitrateMbps || '';
    dom.editSmartToggle.checked = Boolean(currentSpec.hasSmartCompression);
    dom.editSmartName.value = currentSpec.smartName || '';
  }

  /* ------------------------------------------------------------------------
     Datasheet analysis — local parser
     ------------------------------------------------------------------------ */
  let pdfjsPromise = null;
  function loadPdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    if (!pdfjsPromise) {
      pdfjsPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = PDFJS_SRC;
        s.async = true;
        s.onload = () => {
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
          resolve(window.pdfjsLib);
        };
        s.onerror = () => {
          pdfjsPromise = null;
          reject(new Error('PDFJS_LOAD_FAILED'));
        };
        document.head.appendChild(s);
      });
    }
    return pdfjsPromise;
  }

  async function extractPdfText(file) {
    const pdfjsLib = await loadPdfJs();
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    const pagesToRead = Math.min(pdf.numPages, 6);
    // Read pages in parallel instead of one after another
    const pages = await Promise.all(
      Array.from({ length: pagesToRead }, (_, i) =>
        pdf.getPage(i + 1).then(p => p.getTextContent()).then(c => c.items.map(it => it.str).join(' '))
      )
    );
    return pages.join('\n');
  }

  // Finds the encoder's bitrate ceiling in datasheet text. Skips network port
  // speeds ("10/100 Mbps", "100Base-TX", "Gigabit Ethernet") and prefers values
  // written next to "bit rate" (e.g. "Bit rate: 32 Kbps to 16 Mbps").
  function findMaxBitrateMbps(text) {
    const candidates = [];
    const re = /(\d{1,5}(?:\.\d+)?)\s*(M|K)\s*(?:bps|bit\/s|b\/s)\b/gi;
    for (const m of text.matchAll(re)) {
      const before = text.slice(Math.max(0, m.index - 60), m.index);
      const after = text.slice(m.index, m.index + m[0].length + 40);
      if (/\/\s*$/.test(before)) continue; // second number of "10/100 Mbps"
      if (/ethernet|base-?t|rj-?45|network\s*(?:port|interface)|\blan\b|10\/100|wi-?fi|802\.11/i.test(before.slice(-40) + after)) continue;
      const mbps = m[2].toUpperCase() === 'K' ? parseFloat(m[1]) / 1000 : parseFloat(m[1]);
      if (!(mbps >= 2 && mbps <= 100)) continue;
      const nearBitrate = /bit\s*-?rate|bitrate|stream|video\s*compression|קצב/i.test(before);
      candidates.push({ mbps, nearBitrate });
    }
    if (!candidates.length) return null;
    const preferred = candidates.filter(c => c.nearBitrate);
    const pool = preferred.length ? preferred : candidates;
    return Math.max(...pool.map(c => c.mbps));
  }

  function parseSpecLocally(rawText, fileName = '') {
    const text = rawText || '';

    // 1. Resolution (explicit WxH first, then MP keywords)
    let width = 0, height = 0;
    let bestArea = 0;
    for (const m of text.matchAll(/\b([1-6]\d{3})\s*[x×*]\s*([1-4]\d{3})\b/gi)) {
      const w = parseInt(m[1], 10);
      const h = parseInt(m[2], 10);
      if (w >= 640 && w <= 8192 && h >= 480 && h <= 8192 && w * h > bestArea) {
        bestArea = w * h;
        width = w;
        height = h;
      }
    }

    if (!width) {
      if (/\b(8\s*MP|4K|UHD)\b/i.test(text)) { width = 3840; height = 2160; }
      else if (/\b5\s*MP\b/i.test(text)) { width = 2592; height = 1944; }
      else if (/\b4\s*MP\b/i.test(text)) { width = 2560; height = 1440; }
      else if (/\b(2\s*MP|1080p|Full\s*HD)\b/i.test(text)) { width = 1920; height = 1080; }
      else { width = 2560; height = 1440; } // safe default
    }

    // 2. FPS (operational cap at 25)
    let fps = 25;
    let maxFps = 0;
    for (const m of text.matchAll(/(\d{1,2})\s*(?:\/\s*(\d{1,2})\s*)?fps\b/gi)) {
      for (const v of [parseInt(m[1], 10), m[2] ? parseInt(m[2], 10) : 0]) {
        if (v >= 5 && v <= 60 && v > maxFps) maxFps = v;
      }
    }
    if (maxFps) fps = Math.min(25, maxFps);

    // 3. H.265 support
    const supportsH265 = /H\.?\s*265|HEVC/i.test(text);

    // 4. Smart compression
    let hasSmartCompression = false;
    let smartName = 'ללא';
    if (/Zipstream/i.test(text)) { hasSmartCompression = true; smartName = 'Zipstream'; }
    else if (/WiseStream/i.test(text)) {
      hasSmartCompression = true;
      smartName = (text.match(/WiseStream\s*(?:III|II|3|2)?/i) || ['WiseStream'])[0].trim();
    } else if (/Smart\s*H\.?\s*265\+/i.test(text)) { hasSmartCompression = true; smartName = 'Smart H.265+'; }
    else if (/H\.?\s*265\+/i.test(text)) { hasSmartCompression = true; smartName = 'H.265+'; }
    else if (/Smart\s*Codec|Ultra\s*265|U-Code/i.test(text)) { hasSmartCompression = true; smartName = 'Smart Codec'; }

    // 5. Sensor tier & label
    let sensorTier = 'standard';
    let sensorLabel = '';
    const sensorMatch = text.match(/1\s*\/\s*(1\.2|1\.7|1\.8|2\.5|2\.7|2\.8|2\.9|3\.0|3)\s*(?:"|”|''|inch)?/i);
    const luxMatch = text.match(/\b(0\.00\d+|0\.0\d+|0\.\d+)\s*lux\b/i);
    if (sensorMatch) sensorLabel = `1/${sensorMatch[1]}" CMOS`;

    const sensorDenom = sensorMatch ? parseFloat(sensorMatch[1]) : null;
    const luxVal = luxMatch ? parseFloat(luxMatch[1]) : null;

    if (
      (sensorDenom && sensorDenom <= 1.9) ||
      (luxVal !== null && luxVal < 0.005) ||
      /Lightfinder|ColorVu|DarkFighter|Starlight\+|Full-Color/i.test(text)
    ) {
      sensorTier = 'premium';
    } else if (sensorDenom && sensorDenom >= 3.0) {
      sensorTier = 'basic';
    }

    // 6. Max bitrate (Mbps)
    const maxBitrateMbps = findMaxBitrateMbps(text);

    // 7. Manufacturer & model
    let manufacturer = '';
    for (const b of BRAND_PATTERNS) {
      if (b.word.test(text) || b.loose.test(fileName)) {
        manufacturer = b.name;
        break;
      }
    }

    let model = '';
    const modelCodeMatch = text.match(/\b(?:DS-[A-Z0-9-]{4,}|IPC-[A-Z0-9-]{4,}|[PQFMXQ]\d{4}[A-Z0-9-]*|XNO-\d{4}[A-Z0-9-]*|XNV-\d{4}[A-Z0-9-]*|QNO-\d{4}[A-Z0-9-]*|DH-IPC-[A-Z0-9-]+)\b/);
    if (modelCodeMatch) {
      model = modelCodeMatch[0];
    } else if (fileName) {
      model = fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
    } else {
      const firstCleanLine = text.split('\n').map(l => l.trim()).find(l => l.length >= 4 && l.length <= 65);
      model = firstCleanLine || 'מצלמת אבטחה (מדאטאשיט)';
    }

    return {
      model,
      manufacturer,
      maxWidth: width,
      maxHeight: height,
      fps,
      supportsH265,
      hasSmartCompression,
      smartName,
      sensorTier,
      sensorLabel,
      minBitrateMbps: null,
      maxBitrateMbps,
      confidenceNote: 'הנתונים זוהו אוטומטית מהטקסט. כדאי לבדוק אותם בחלק "בדיקה ותיקון של נתוני המצלמה" למטה.',
      sourceLabel: 'ניתוח מקומי'
    };
  }

  /* ------------------------------------------------------------------------
     Datasheet analysis — optional Gemini AI (only when a key is saved)
     ------------------------------------------------------------------------ */
  const AI_EXTRACTION_PROMPT = `אתה מהנדס מערכות CCTV. נתח את דאטאשיט המצלמה המצורף והחזר JSON מדויק בלבד:
- model: שם הדגם של המצלמה.
- manufacturer: שם היצרן.
- maxWidth, maxHeight: הרזולוציה המקסימלית בפיקסלים (למשל 2560 ו-1440).
- fps: קצב הפריימים המומלץ לתכנון — קצב הפריימים המקסימלי הנתמך ברזולוציה הראשית, אך מוגבל לכל היותר ל-25 FPS.
- supportsH265: true אם המצלמה תומכת ב-H.265 / HEVC, אחרת false.
- hasSmartCompression: true אם מוזכרת דחיסה חכמה כמו Zipstream, WiseStream, H.265+, Smart H.265+, Smart Codec או Ultra 265.
- smartName: שם הטכנולוגיה (למשל "Zipstream", "WiseStream II", "H.265+") או "ללא".
- sensorTier: "premium" לחיישני 1/1.2", 1/1.8", רגישות מתחת ל-0.005 Lux או Lightfinder/ColorVu/Starlight+; "standard" ל-1/2.8" או 1/2.7"; "basic" ל-1/3" ומטה.
- sensorLabel: תווית קצרה כמו 1/1.8" CMOS.
- minBitrateMbps: גבול Bitrate תחתון ב-Mbps אם מופיע במפרט, אחרת null.
- maxBitrateMbps: גבול Bitrate עליון ב-Mbps אם מופיע במפרט, אחרת null.
- confidenceNote: הערה קצרה בעברית רק אם נתון משמעותי היה חסר והוערך (אחרת מחרוזת ריקה "").`;

  const AI_RESPONSE_SCHEMA = {
    type: 'OBJECT',
    properties: {
      model: { type: 'STRING' },
      manufacturer: { type: 'STRING' },
      maxWidth: { type: 'INTEGER' },
      maxHeight: { type: 'INTEGER' },
      fps: { type: 'INTEGER' },
      supportsH265: { type: 'BOOLEAN' },
      hasSmartCompression: { type: 'BOOLEAN' },
      smartName: { type: 'STRING' },
      sensorTier: { type: 'STRING', enum: ['premium', 'standard', 'basic'] },
      sensorLabel: { type: 'STRING' },
      minBitrateMbps: { type: 'NUMBER', nullable: true },
      maxBitrateMbps: { type: 'NUMBER', nullable: true },
      confidenceNote: { type: 'STRING' }
    },
    required: ['model', 'manufacturer', 'maxWidth', 'maxHeight', 'fps', 'supportsH265', 'hasSmartCompression', 'smartName', 'sensorTier', 'sensorLabel', 'confidenceNote']
  };

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function callGeminiAnalyzer(parts, apiKey) {
    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
    const body = JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: AI_RESPONSE_SCHEMA }
    });

    // Retry with backoff for transient throttling (429 / 503)
    const delays = [1000, 2000];
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      const response = await fetch(apiUrl, {
        method: 'POST',
        // Key goes in a header, not the URL, so it doesn't end up in logs or history
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body
      });

      if (response.ok) {
        const result = await response.json();
        const rawJson = result?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!rawJson) throw new Error('Empty AI response');
        const data = JSON.parse(rawJson);
        data.fps = Math.min(25, Math.max(1, Number(data.fps) || 25));
        data.sourceLabel = 'ניתוח AI';
        return data;
      }

      if ((response.status === 429 || response.status === 503) && attempt < delays.length) {
        await new Promise(r => setTimeout(r, delays[attempt]));
        continue;
      }

      throw new Error(`HTTP ${response.status}`);
    }
    throw new Error('AI unavailable');
  }

  function setLoading(title, subtitle) {
    dom.loadingTitle.textContent = title;
    dom.loadingSubtext.textContent = subtitle || '';
  }

  async function handleFileUpload(file) {
    if (!file) return;
    hideMessage();

    const name = file.name.toLowerCase();
    const isPdf = file.type === 'application/pdf' || name.endsWith('.pdf');
    const isText = file.type === 'text/plain' || name.endsWith('.txt');
    const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(file.name);
    const apiKey = getSavedApiKey();

    showView('loading');
    setLoading('מנתח את הדאטאשיט...', file.name);

    try {
      let spec = null;

      // 1. AI analysis — only when the user saved a key. Without one, the request
      //    can only fail, so skipping it saves a round-trip and keeps the file local.
      if (apiKey) {
        setLoading('מנתח את הדאטאשיט עם AI...', file.name);
        try {
          const parts = isText
            ? [{ text: `${AI_EXTRACTION_PROMPT}\n\n${await file.text()}` }]
            : [
                { text: AI_EXTRACTION_PROMPT },
                { inlineData: { mimeType: file.type || (isPdf ? 'application/pdf' : 'image/png'), data: await fileToBase64(file) } }
              ];
          spec = await callGeminiAnalyzer(parts, apiKey);
        } catch (aiErr) {
          console.warn('AI analysis failed, using local parser:', aiErr);
        }
      }

      // 2. Local analysis in the browser
      if (!spec) {
        if (isPdf) {
          setLoading('קורא את קובץ ה-PDF...', file.name);
          const pdfText = await extractPdfText(file);
          if (!pdfText || pdfText.trim().length < 15) throw new Error('SCANNED_PDF_NO_API');
          spec = parseSpecLocally(pdfText, file.name);
        } else if (isText) {
          spec = parseSpecLocally(await file.text(), file.name);
        } else if (isImage) {
          throw new Error('IMAGE_NO_API');
        } else {
          throw new Error('UNSUPPORTED_FILE');
        }
      }

      applyLoadedSpec(spec);
    } catch (err) {
      showView('upload');
      if (err.message === 'IMAGE_NO_API') {
        showMessage('לניתוח תמונה נדרש מפתח Gemini API (בכפתור "הגדרות AI"). אפשר גם להעלות קובץ PDF או להדביק טקסט מהמפרט.', 'warning');
      } else if (err.message === 'SCANNED_PDF_NO_API') {
        showMessage('ה-PDF נראה כמו סריקה (תמונה) בלי טקסט לקריאה. הוסיפו מפתח Gemini API בכפתור "הגדרות AI", או הדביקו את טקסט המפרט.', 'warning');
      } else if (err.message === 'PDFJS_LOAD_FAILED') {
        showMessage('לא הצלחנו לטעון את קורא ה-PDF. בדקו את החיבור לאינטרנט ונסו שוב, או הדביקו את טקסט המפרט.', 'error');
      } else {
        showMessage('לא הצלחנו לקרוא את הקובץ. ודאו שזה קובץ PDF, תמונה או טקסט תקין ונסו שוב.', 'error');
      }
    }
  }

  async function analyzePastedText() {
    const raw = dom.specTextInput.value.trim();
    if (!raw) {
      showMessage('הדביקו קודם טקסט מהמפרט של המצלמה.', 'warning');
      return;
    }

    hideMessage();
    const apiKey = getSavedApiKey();
    showView('loading');
    setLoading(apiKey ? 'מנתח את הטקסט עם AI...' : 'מנתח את הטקסט...', '');

    let spec = null;
    if (apiKey) {
      try {
        spec = await callGeminiAnalyzer([{ text: `${AI_EXTRACTION_PROMPT}\n\n${raw}` }], apiKey);
      } catch (aiErr) {
        console.warn('AI analysis failed, using local parser:', aiErr);
      }
    }

    try {
      applyLoadedSpec(spec || parseSpecLocally(raw));
    } catch (err) {
      showView('upload');
      showMessage('אירעה שגיאה בניתוח הטקסט. נסו שוב.', 'error');
    }
  }

  /* ------------------------------------------------------------------------
     Events
     ------------------------------------------------------------------------ */
  function init() {
    updateApiKeyIndicator();

    // Messages & API modal
    dom.bannerClose.addEventListener('click', hideMessage);
    dom.apiBtn.addEventListener('click', openApiModal);
    dom.apiModalClose.addEventListener('click', closeApiModal);
    dom.apiKeyCancel.addEventListener('click', closeApiModal);
    dom.apiKeySave.addEventListener('click', saveApiKey);
    dom.apiKeyClear.addEventListener('click', clearApiKey);
    dom.apiModal.addEventListener('click', e => { if (e.target === dom.apiModal) closeApiModal(); });
    dom.apiKeyInput.addEventListener('keydown', e => { if (e.key === 'Enter') saveApiKey(); });

    // Upload (the drop zone is a <label> for the file input, so clicks open the picker natively)
    dom.dropZone.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); dom.fileInput.click(); }
    });
    dom.fileInput.addEventListener('change', e => {
      if (e.target.files && e.target.files[0]) handleFileUpload(e.target.files[0]);
    });
    dom.dropZone.addEventListener('dragover', e => {
      e.preventDefault();
      dom.dropZone.classList.add('is-dragover');
    });
    dom.dropZone.addEventListener('dragleave', () => dom.dropZone.classList.remove('is-dragover'));
    dom.dropZone.addEventListener('drop', e => {
      e.preventDefault();
      dom.dropZone.classList.remove('is-dragover');
      if (e.dataTransfer.files && e.dataTransfer.files[0]) handleFileUpload(e.dataTransfer.files[0]);
    });

    dom.toggleTextBtn.addEventListener('click', togglePasteArea);
    dom.analyzeTextBtn.addEventListener('click', analyzePastedText);

    document.querySelectorAll('[data-example]').forEach(btn => {
      btn.addEventListener('click', () => {
        hideMessage();
        applyLoadedSpec({ ...EXAMPLES[btn.dataset.example] });
      });
    });

    // Results actions
    dom.resetBtn.addEventListener('click', resetToUpload);
    dom.printBtn.addEventListener('click', () => window.print());

    // Project controls
    dom.resolutionSelect.addEventListener('change', e => {
      const [w, h] = e.target.value.split('x').map(Number);
      if (w && h) {
        selectedWidth = w;
        selectedHeight = h;
        renderSummary();
      }
    });

    for (const btn of dom.codecBtns) {
      btn.addEventListener('click', () => {
        selectedCodec = btn.dataset.codec;
        renderSummary();
      });
    }

    document.querySelectorAll('[data-step]').forEach(btn => {
      btn.addEventListener('click', () => {
        const delta = Number(btn.dataset.delta);
        if (btn.dataset.step === 'cameras') cameraCount = Math.max(1, Math.min(5000, cameraCount + delta));
        else retentionDays = Math.max(1, Math.min(3650, retentionDays + delta));
        renderSummary();
      });
    });

    dom.cameraCountInput.addEventListener('input', e => {
      const val = parseInt(e.target.value, 10);
      if (!isNaN(val) && val >= 1) {
        cameraCount = Math.min(5000, val);
        renderSummary();
      }
    });

    dom.retentionDaysInput.addEventListener('input', e => {
      const val = parseInt(e.target.value, 10);
      if (!isNaN(val) && val >= 1) {
        retentionDays = Math.min(3650, val);
        renderSummary();
      }
    });

    // Scenario rows (delegated — survives re-renders without re-binding)
    const pickScene = tr => {
      if (!tr) return;
      activeSceneId = tr.dataset.scene;
      renderSummary();
    };
    dom.scenarioBody.addEventListener('click', e => pickScene(e.target.closest('tr[data-scene]')));
    dom.scenarioBody.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      pickScene(e.target.closest('tr[data-scene]'));
    });

    // Edit extracted specs
    dom.editModel.addEventListener('input', e => {
      if (!currentSpec) return;
      currentSpec.model = e.target.value || 'מצלמת אבטחה';
      currentSpec.manufacturer = '';
      renderSummary();
    });
    dom.editFps.addEventListener('input', e => {
      if (!currentSpec) return;
      currentSpec.fps = Math.max(1, Math.min(60, parseInt(e.target.value, 10) || 25));
      renderSummary();
    });
    dom.editSensorTier.addEventListener('change', e => {
      if (!currentSpec) return;
      currentSpec.sensorTier = e.target.value;
      currentSpec.sensorLabel = '';
      renderSummary();
    });
    dom.editMaxBitrate.addEventListener('input', e => {
      if (!currentSpec) return;
      const v = parseFloat(e.target.value);
      currentSpec.maxBitrateMbps = (!isNaN(v) && v > 0) ? v : null;
      renderSummary();
    });
    dom.editNightHours.addEventListener('input', e => {
      const v = parseFloat(e.target.value);
      nightHours = isNaN(v) ? 12 : Math.max(0, Math.min(24, v));
      if (currentSpec) renderSummary();
    });
    dom.editRecordPercent.addEventListener('input', e => {
      const v = parseFloat(e.target.value);
      recordingPercent = isNaN(v) ? 100 : Math.max(1, Math.min(100, v));
      if (currentSpec) renderSummary();
    });
    dom.editSmartToggle.addEventListener('change', e => {
      if (!currentSpec) return;
      currentSpec.hasSmartCompression = e.target.checked;
      renderSummary();
    });
    dom.editSmartName.addEventListener('input', e => {
      if (!currentSpec) return;
      currentSpec.smartName = e.target.value.trim();
      renderSummary();
    });
  }

  init();
})();
