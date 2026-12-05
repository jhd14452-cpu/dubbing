/* YouTranslate Mobile v31 - Universal Multi-Platform Dubbing, Bilingual Overlay & PiP (Quetta Android Optimized) */
(function () {
  'use strict';
  if (window.__YTM_UNI_DUB__) return;
  const HOST = (location.hostname || '').toLowerCase();
  if (!HOST || HOST === 'www.youtube.com' || HOST === 'm.youtube.com') return;
  window.__YTM_UNI_DUB__ = 1;

  const SILENT_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=';
  const EVENT_CAP = 'ytm-uni-capture';
  const EVENT_READY = 'ytm-uni-ready';
  const EVENT_PROBE = 'ytm-uni-probe';
  const NON_CONTAINER_TAGS = new Set(['IFRAME', 'VIDEO', 'BWP-VIDEO', 'AUDIO', 'OBJECT', 'EMBED', 'CANVAS', 'IMG', 'INPUT']);
  const EXT_RATE_TAG = 0.001; // +0.001 tag distinguishes extension-adjusted playbackRate from user change
  const MIN_AUDIBLE_VOL = 1e-5; // Prevents mobile Chromium MSE stall when ducking to 0%

  const VOICES = [
    { lang: 'vi', voice: 'vi-VN-NamMinhNeural', label: 'Tiếng Việt — Nam Minh (Nam)' },
    { lang: 'vi', voice: 'vi-VN-HoaiMyNeural', label: 'Tiếng Việt — Hoài My (Nữ)' },
    { lang: 'vi', voice: 'en-US-EmmaMultilingualNeural', label: 'Tiếng Việt — Emma Đa ngôn ngữ (Nữ)' },
    { lang: 'en', voice: 'en-US-AriaNeural', label: 'English — Aria (Female)' },
    { lang: 'en', voice: 'en-US-GuyNeural', label: 'English — Guy (Male)' },
    { lang: 'zh', voice: 'zh-CN-XiaoxiaoNeural', label: '中文 — Xiaoxiao' },
    { lang: 'ja', voice: 'ja-JP-NanamiNeural', label: '日本語 — Nanami' },
    { lang: 'ko', voice: 'ko-KR-SunHiNeural', label: '한국어 — SunHi' },
    { lang: 'fr', voice: 'fr-FR-DeniseNeural', label: 'Français — Denise' },
    { lang: 'de', voice: 'de-DE-KatjaNeural', label: 'Deutsch — Katja' },
    { lang: 'es', voice: 'es-ES-ElviraNeural', label: 'Español — Elvira' },
    { lang: 'ru', voice: 'ru-RU-SvetlanaNeural', label: 'Русский — Svetlana' },
    { lang: 'th', voice: 'th-TH-PremwadeeNeural', label: 'ไทย — Premwadee' },
    { lang: 'id', voice: 'id-ID-GadisNeural', label: 'Indonesia — Gadis' }
  ];

  const LANGS = [
    { code: 'vi', label: 'Tiếng Việt' },
    { code: 'en', label: 'English' },
    { code: 'zh-CN', label: '中文 (Giản thể)' },
    { code: 'zh-TW', label: '中文 (Phồn thể)' },
    { code: 'ja', label: '日本語' },
    { code: 'ko', label: '한국어' },
    { code: 'fr', label: 'Français' },
    { code: 'de', label: 'Deutsch' },
    { code: 'es', label: 'Español' },
    { code: 'ru', label: 'Русский' },
    { code: 'th', label: 'ไทย' },
    { code: 'id', label: 'Bahasa Indonesia' }
  ];

  // State
  const cfg = {
    uniEnabled: true,
    disabledDomains: [],
    targetLang: 'vi',
    voiceName: 'vi-VN-NamMinhNeural',
    videoVolume: 15,
    speechSpeed: 1.2,
    subtitleMode: 'bilingual', // bilingual | translated | original | off
    fontScale: 1.0,
    bottomPct: 10,
    offsetSec: 0,
    autoContinueDubbing: true,
    dualSpeedSync: true,
    vocalRemoval: false,
    pronRules: []
  };

  let activeVideo = null;
  let dubActive = false;
  let drawerOpen = false;
  let forceUiShown = false;
  let statusText = 'Chưa có phụ đề';
  let statusKind = 'idle'; // idle | loading | playing | error

  // Tracks: { id, label, lang, url, format, cues: null | [{start, end, text, trans}] }
  const tracks = [];
  const seenUrls = new Set();
  let selectedTrackId = '';
  let cues = [];
  let translatingRanges = new Set();

  // Audio & Dual-Speed Sync state
  let ttsAudio = null;
  const audioCache = new Map();
  const MAX_AUDIO_CACHE = 20;
  const inflightTts = new Map();
  let currentCueIdx = -1;
  let lastSpokenIdx = -1;
  let playToken = 0;
  let isSpeaking = false;
  let speechFallbackActive = false;
  let userBaseRate = 1.0;
  let lastExtRate = null;

  // Smooth Auto-Ducking & Center-Channel Vocal Removal (Web Audio L - R) state
  let userBaseVol = 1.0;
  let lastSetVol = null;
  let duckTimer = null;
  let graceTimer = null;
  let isDucked = false;
  let xMutedByExt = false;

  const webAudioMap = new WeakMap(); // video -> { ctx, src, directGain, sideGain, active }

  // UI refs (Shadow DOM)
  let shadowHost = null;
  let shadowRoot = null;
  let resizeObs = null;
  let ui = {};

  // ============================================================================
  // Helpers & Messaging
  // ============================================================================
  function baseLang(code) {
    if (!code) return '';
    const n = String(code).trim().replace(/_/g, '-').toLowerCase();
    if (!n || n === 'auto') return '';
    if (n.startsWith('zh-tw') || n.startsWith('zh-hk') || n.startsWith('zh-hant')) return 'zh-hant';
    if (n.startsWith('zh')) return 'zh-hans';
    return n.split('-')[0];
  }

  function isDomainDisabled() {
    if (!cfg.uniEnabled) return true;
    const list = Array.isArray(cfg.disabledDomains) ? cfg.disabledDomains : [];
    return list.some((d) => {
      const clean = String(d || '').trim().toLowerCase();
      return clean && (HOST === clean || HOST.endsWith('.' + clean));
    });
  }

  function sendBg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (chrome.runtime.lastError) {
            resolve({ success: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(res || { success: false, error: 'empty_response' });
        });
      } catch (e) {
        resolve({ success: false, error: String(e) });
      }
    });
  }

  function addSkipFlag(url) {
    try {
      const u = new URL(url, location.href);
      u.searchParams.set('ytm_skip', '1');
      return u.toString();
    } catch (e) {
      return url;
    }
  }

  async function fetchRemoteText(url, headers) {
    const flagged = addSkipFlag(url);
    try {
      const targetOrigin = new URL(url, location.href).origin;
      if (targetOrigin === location.origin) {
        const r = await fetch(flagged, { credentials: 'include', headers: headers || {} });
        if (r.ok) return await r.text();
      }
    } catch (e) {}
    const bgRes = await sendBg({ action: 'YTM_UNI_FETCH', url, headers: headers || {} });
    if (bgRes && bgRes.success && typeof bgRes.text === 'string') return bgRes.text;
    try {
      const r2 = await fetch(flagged, { headers: headers || {} });
      if (r2.ok) return await r2.text();
    } catch (e) {}
    return '';
  }

  function injectHookFallback() {
    try {
      if (!chrome.runtime || !chrome.runtime.getURL) return;
      const src = chrome.runtime.getURL('universal_hook.js');
      if (document.querySelector('script[src="' + src + '"]')) return;
      const s = document.createElement('script');
      s.src = src;
      s.async = false;
      (document.documentElement || document.head).appendChild(s);
      s.onload = () => { try { s.remove(); } catch (e) {} };
    } catch (e) {}
  }

  function applyPronRulesLocal(txt) {
    let out = String(txt || '');
    const rules = Array.isArray(cfg.pronRules) ? cfg.pronRules : [];
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i];
      if (!r || r.enabled === false || !r.matchText || !r.replacementText) continue;
      try {
        const esc = r.matchText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp(esc, 'gi'), r.replacementText);
      } catch (e) {}
    }
    return out;
  }

  // ============================================================================
  // Multi-Format Subtitle Parser + Unicode Noise/Speaker Filter + Smart Merger
  // ============================================================================
  function foldUnicode(s) {
    try {
      return String(s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd').replace(/Đ/g, 'D')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
    } catch (e) {
      return String(s || '').toLowerCase().trim();
    }
  }

  const SOUND_EFFECT_MARKERS = new Set([
    'music', 'music playing', 'upbeat music', 'dramatic music', 'soft music', 'background music',
    'applause', 'clapping', 'laughter', 'laughing', 'chuckles', 'giggles', 'cheering', 'cheers',
    'sigh', 'sighs', 'groan', 'groans', 'cough', 'coughs', 'clears throat', 'sneezes', 'sniffles',
    'silence', 'inaudible', 'crosstalk', 'indistinct chatter', 'indistinct', 'footsteps', 'door opens',
    'door closes', 'phone ringing', 'beeping', 'bell rings', 'gasps', 'screams', 'crying', 'sobbing',
    'sound effect', 'sound effects', 'sfx', 'foreign', 'speaking foreign language', '__',
    'nhac', 'am nhac', 'nhac nen', 'vo tay', 'tieng cuoi', 'tieng vo tay', 'tieng buoc chan',
    'ho', 'tho dai', 'im lang', 'am thanh', 'hieu ung am thanh',
    '音楽', '拍手', '笑い', '笑い声', '歓声', '効果音',
    '音乐', '背景音乐', '掌声', '笑声', '欢呼', '音效',
    '음악', '박수', '웃음'
  ]);

  const FUNCTIONAL_MARKERS = /^(?:note|question|warning|important|tip|example|hint|update|correction|answer|q|a|luu y|chu y|cau hoi)\b/i;

  const NOTES_RE = /[♪♫♬🎵🎶★☆]+/g;
  const TAGS_RE = /<[^>]+>|\{\\[^}]+\}/g;
  const END_PUNCT_RE = /(?:[.?!…]["'”’)\]]*|[。？！…]["'”’」』）】]*)$/;
  const ABBR_EX_RE = /(?:\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|Rev|Gen|Capt|vs|etc|e\.g|i\.e|fig|no|vol|approx|inc|ltd|co|Jan|Feb|Mar|Apr|Aug|Sep|Sept|Oct|Nov|Dec)|(?:\b[A-Za-z]\.){2,}|\d+\.\d+)\.$/i;
  const TECH_EXT_RE = /\b[A-Za-z0-9_-]+\.(?:com|net|org|io|vn|co|ai|dev|app|edu|gov|tv|gg|me|xyz|js|ts|jsx|tsx|py|json|md|css|html|xml|yml|yaml|sql|sh|exe|zip|crx|mp4|mp3|vtt|srt|ass)$/i;

  function stripSoundEffects(text) {
    return String(text || '').replace(/([\[(（【])\s*([^\]\)）】]{1,60})\s*([\])）】])/g, (full, open, inner) => {
      const rawInner = inner.trim();
      if (!rawInner) return '';
      if (FUNCTIONAL_MARKERS.test(rawInner)) return full;
      if (/^_+$/.test(rawInner)) return '';
      const folded = foldUnicode(rawInner);
      if (SOUND_EFFECT_MARKERS.has(folded)) return '';
      for (const marker of SOUND_EFFECT_MARKERS) {
        if (marker.length >= 4 && (folded === marker || folded.startsWith(marker + ' ') || folded.endsWith(' ' + marker))) {
          return '';
        }
      }
      return full;
    });
  }

  function stripSpeakerPrefix(text) {
    // Strip "John Doe:" or "SPEAKER 1:" at start, while preserving Note:/Warning:/http:/https:/12:30
    const m = text.match(/^([A-Za-z\u00C0-\u024F\u1E00-\u1EFF0-9_.\- ]{1,26}):\s+(.+)$/);
    if (!m) return text;
    const label = m[1].trim();
    const rest = m[2].trim();
    if (!rest) return text;
    if (/^(?:note|warning|important|tip|question|answer|example|update|http|https|ftp|step|part|chapter|chu y|luu y|cau hoi|\d+)$/i.test(label)) {
      return text;
    }
    if (/^\d+$/.test(label)) return text;
    if (label.split(/\s+/).length > 3) return text;
    return rest;
  }

  function cleanCueText(raw) {
    let s = String(raw || '')
      .replace(/\\N/g, ' ')
      .replace(TAGS_RE, '')
      .replace(NOTES_RE, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ');
    s = stripSoundEffects(s);
    s = s.replace(/^[\-–—>\s]+/, '').replace(/\s+/g, ' ').trim();
    s = stripSpeakerPrefix(s);
    return s.trim();
  }

  // Native Intl.Segmenter with hidden iframe fallback if site overrode Intl.Segmenter
  let cachedSegmenterCtor = null;
  function getSegmenterCtor() {
    if (cachedSegmenterCtor !== null) return cachedSegmenterCtor;
    try {
      if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
        const test = new Intl.Segmenter('en', { granularity: 'sentence' });
        if (test && typeof test.segment === 'function') {
          cachedSegmenterCtor = Intl.Segmenter;
          return cachedSegmenterCtor;
        }
      }
    } catch (e) {}
    try {
      const iframe = document.createElement('iframe');
      iframe.style.display = 'none';
      (document.documentElement || document.body).appendChild(iframe);
      const Ctor = iframe.contentWindow && iframe.contentWindow.Intl && iframe.contentWindow.Intl.Segmenter;
      iframe.remove();
      if (typeof Ctor === 'function') {
        cachedSegmenterCtor = Ctor;
        return cachedSegmenterCtor;
      }
    } catch (e) {}
    cachedSegmenterCtor = false;
    return false;
  }

  function mergeBoundaryOverlap(prevText, nextText, isCjk) {
    const a = prevText.trim();
    const b = nextText.trim();
    if (!a || !b) return a + (a && b && !isCjk ? ' ' : '') + b;

    // Pull leading punctuation mistakenly pushed to next cue
    const leadPunct = b.match(/^([,.;:!?…，。；：！？]+)\s*(.*)$/);
    if (leadPunct) {
      const rest = leadPunct[2] || '';
      return a + leadPunct[1] + (rest ? (isCjk ? '' : ' ') + rest : '');
    }

    if (!isCjk) {
      const aWords = a.split(/\s+/);
      const bWords = b.split(/\s+/);
      const maxOverlap = Math.min(4, aWords.length, bWords.length);
      for (let len = maxOverlap; len >= 1; len--) {
        const tail = aWords.slice(-len).join(' ').toLowerCase();
        const head = bWords.slice(0, len).join(' ').toLowerCase();
        if (tail === head && tail.length >= 2) {
          const rem = bWords.slice(len).join(' ');
          return rem ? a + ' ' + rem : a;
        }
      }
      return a + ' ' + b;
    }
    return a + b;
  }

  function parseTimeToSec(str) {
    const clean = String(str || '').trim().replace(',', '.');
    const parts = clean.split(':').map(Number);
    if (parts.some((x) => !Number.isFinite(x))) return NaN;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0];
  }

  function parseVttOrSrt(raw) {
    const out = [];
    const text = String(raw || '').replace(/^\uFEFF/, '').replace(/\r/g, '');
    const blocks = text.split(/\n\n+/);
    const reTime = /(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{2,3}\s*-->\s*(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{2,3}/;
    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i].split('\n');
      const idx = lines.findIndex((l) => reTime.test(l));
      if (idx < 0) continue;
      const m = lines[idx].match(reTime);
      if (!m) continue;
      const [sStr, eStr] = m[0].split('-->');
      const start = parseTimeToSec(sStr);
      const end = parseTimeToSec(eStr);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
      const txt = cleanCueText(lines.slice(idx + 1).join(' '));
      if (txt) out.push({ start, end, text: txt });
    }
    return out;
  }

  function parseAssOrSsa(raw) {
    const out = [];
    const lines = String(raw || '').replace(/\r/g, '').split('\n');
    let formatCols = null;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (/^Format:/i.test(l)) {
        formatCols = l.replace(/^Format:\s*/i, '').split(',').map((s) => s.trim().toLowerCase());
      } else if (/^Dialogue:/i.test(l)) {
        const body = l.replace(/^Dialogue:\s*/i, '');
        const parts = body.split(',');
        const startIdx = formatCols ? Math.max(0, formatCols.indexOf('start')) : 1;
        const endIdx = formatCols ? Math.max(0, formatCols.indexOf('end')) : 2;
        const textIdx = formatCols ? Math.max(0, formatCols.indexOf('text')) : 9;
        if (parts.length <= textIdx) continue;
        const start = parseTimeToSec(parts[startIdx]);
        const end = parseTimeToSec(parts[endIdx]);
        const txt = cleanCueText(parts.slice(textIdx).join(','));
        if (Number.isFinite(start) && Number.isFinite(end) && end > start && txt) {
          out.push({ start, end, text: txt });
        }
      }
    }
    return out;
  }

  function parseJsonSubtitles(raw) {
    let data = raw;
    if (typeof raw === 'string') {
      try { data = JSON.parse(raw); } catch (e) { return []; }
    }
    if (!data || typeof data !== 'object') return [];

    // 1. YouTube / Google Drive json3
    if (Array.isArray(data.events)) {
      const filtered = data.events
        .filter((e) => e && Array.isArray(e.segs) && e.segs.length && !e.wpWinPosId && !e.wsWinStyleId)
        .sort((a, b) => (a.tStartMs || 0) - (b.tStartMs || 0));
      const out = [];
      for (let i = 0; i < filtered.length; i++) {
        const ev = filtered[i];
        const txt = cleanCueText(ev.segs.map((s) => (s && s.utf8) || '').join(''));
        if (!txt) continue;
        const start = (ev.tStartMs || 0) / 1000;
        const end = start + Math.max(0.5, (ev.dDurationMs || 2000) / 1000);
        if (ev.aAppend && out.length > 0) {
          out[out.length - 1].text = (out[out.length - 1].text + ' ' + txt).trim();
          out[out.length - 1].end = Math.max(out[out.length - 1].end, end);
        } else {
          out.push({ start, end, text: txt });
        }
      }
      return out;
    }

    // 2. Bilibili BCC / Bilibili.tv JSON { body: [{ from, to, content }] }
    if (Array.isArray(data.body)) {
      return data.body.map((b) => ({
        start: Number(b.from) || 0,
        end: Number(b.to) || ((Number(b.from) || 0) + 2),
        text: cleanCueText(b.content || b.text || '')
      })).filter((c) => c.text && c.end > c.start);
    }

    // 3. Wistia Captions JSON
    if (Array.isArray(data.captions)) {
      const valid = data.captions.find((c) => c && c.hash && Array.isArray(c.hash.lines) && c.hash.lines.length);
      if (valid) {
        return valid.hash.lines.map((l) => ({
          start: Number(l.start) || 0,
          end: Number(l.end) || ((Number(l.start) || 0) + 2),
          text: cleanCueText(Array.isArray(l.text) ? l.text.join(' ') : (l.text || ''))
        })).filter((c) => c.text && c.end > c.start);
      }
    }

    // 4. Generic array of { start, end, text }
    if (Array.isArray(data)) {
      return data.map((c) => ({
        start: Number(c.start ?? c.from ?? (c.startMs / 1000)) || 0,
        end: Number(c.end ?? c.to ?? (c.endMs / 1000)) || ((Number(c.start) || 0) + 2),
        text: cleanCueText(c.text || c.content || '')
      })).filter((c) => c.text && c.end > c.start);
    }

    return [];
  }

  function parseTimedtextXml(raw) {
    const out = [];
    const txt = String(raw || '');
    const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    let m;
    while ((m = pRe.exec(txt)) !== null) {
      const attrs = m[1] || '';
      const tM = attrs.match(/\bt=["'](\d+)["']/i);
      const dM = attrs.match(/\bd=["'](\d+)["']/i);
      if (!tM) continue;
      const start = Number(tM[1]) / 1000;
      const dur = dM ? Number(dM[1]) / 1000 : 2;
      const content = cleanCueText(m[2]);
      if (content) out.push({ start, end: start + Math.max(0.3, dur), text: content });
    }
    if (out.length) return out;
    const tRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    while ((m = tRe.exec(txt)) !== null) {
      const attrs = m[1] || '';
      const sM = attrs.match(/\bstart=["']([\d.]+)["']/i);
      const dM = attrs.match(/\bdur=["']([\d.]+)["']/i);
      if (!sM) continue;
      const start = Number(sM[1]);
      const dur = dM ? Number(dM[1]) : 2;
      const content = cleanCueText(m[2]);
      if (content) out.push({ start, end: start + Math.max(0.3, dur), text: content });
    }
    return out;
  }

  function parseAnySubtitle(raw, hintFormat) {
    const s = String(raw || '').trim();
    if (!s) return [];
    let parsed = [];
    if (hintFormat === 'ass' || hintFormat === 'ssa' || /\[Events\]/i.test(s)) {
      parsed = parseAssOrSsa(s);
    } else if (hintFormat === 'json' || s.startsWith('{') || s.startsWith('[')) {
      parsed = parseJsonSubtitles(s);
    } else if (s.startsWith('<?xml') || s.includes('<timedtext') || s.includes('<transcript')) {
      parsed = parseTimedtextXml(s);
    } else {
      parsed = parseVttOrSrt(s);
    }
    return mergeAndNormalizeCues(parsed);
  }

  function isRealSentenceEnd(text, nextText) {
    if (!END_PUNCT_RE.test(text)) return false;
    if (ABBR_EX_RE.test(text)) return false;
    if (TECH_EXT_RE.test(text)) return false;
    // Check Intl.Segmenter on boundary when available
    const Seg = getSegmenterCtor();
    if (Seg && nextText) {
      try {
        const sample = text + ' ' + nextText;
        const segs = Array.from(new Seg('en', { granularity: 'sentence' }).segment(sample));
        if (segs.length <= 1) return false;
      } catch (e) {}
    }
    return true;
  }

  function mergeAndNormalizeCues(rawCues) {
    if (!Array.isArray(rawCues) || !rawCues.length) return [];
    const sorted = rawCues.slice().sort((a, b) => a.start - b.start);
    const dedup = [];
    for (let i = 0; i < sorted.length; i++) {
      const c = sorted[i];
      const prev = dedup[dedup.length - 1];
      if (prev && Math.abs(prev.start - c.start) < 0.15 && prev.text === c.text) {
        prev.end = Math.max(prev.end, c.end);
        continue;
      }
      dedup.push({ start: c.start, end: c.end, text: c.text });
    }

    const merged = [];
    let buf = null;
    for (let i = 0; i < dedup.length; i++) {
      const cur = dedup[i];
      if (!buf) {
        buf = { start: cur.start, end: cur.end, text: cur.text, trans: '' };
        continue;
      }
      const gap = cur.start - buf.end;
      const isCjk = /[\u4e00-\u9fff\u3040-\u30ff]/.test(buf.text);
      const maxChars = isCjk ? 65 : 150;
      const endsSentence = isRealSentenceEnd(buf.text, cur.text);
      const tooLong = (buf.text.length + cur.text.length + 1 > maxChars) || (cur.end - buf.start > 8.5);
      if (endsSentence || gap > 0.6 || tooLong) {
        merged.push(buf);
        buf = { start: cur.start, end: cur.end, text: cur.text, trans: '' };
      } else {
        buf.text = mergeBoundaryOverlap(buf.text, cur.text, isCjk);
        buf.end = Math.max(buf.end, cur.end);
      }
    }
    if (buf) merged.push(buf);

    for (let i = 1; i < merged.length; i++) {
      if (merged[i].start < merged[i - 1].end) {
        merged[i - 1].end = Math.max(merged[i - 1].start + 0.2, merged[i].start);
      }
    }
    return merged;
  }

  // ============================================================================
  // Track Registration & Platform Payload Extractors
  // ============================================================================
  function registerTrack(track) {
    if (!track) return;
    const key = track.url || track.id;
    if (key && seenUrls.has(key)) return;
    if (key) seenUrls.add(key);

    const t = {
      id: track.id || ('trk_' + (tracks.length + 1)),
      label: track.label || track.lang || ('Phụ đề #' + (tracks.length + 1)),
      lang: track.lang || 'auto',
      url: track.url || '',
      format: track.format || 'auto',
      headers: track.headers || null,
      cues: Array.isArray(track.cues) ? track.cues : null
    };
    tracks.push(t);
    renderTrackSelect();

    if (!selectedTrackId) {
      selectTrack(t.id, true);
    }
  }

  function resolveUrl(rel, base) {
    try { return new URL(rel, base || location.href).href; } catch (e) { return rel; }
  }

  function extractHlsSubtitleTracks(m3u8Text, baseUrl) {
    const lines = String(m3u8Text || '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l.startsWith('#EXT-X-MEDIA:') || !/TYPE=SUBTITLES/i.test(l)) continue;
      const uriM = l.match(/URI="([^"]+)"/i);
      if (!uriM) continue;
      const langM = l.match(/LANGUAGE="([^"]+)"/i);
      const nameM = l.match(/NAME="([^"]+)"/i);
      const fullUrl = resolveUrl(uriM[1], baseUrl);
      registerTrack({
        label: (nameM ? nameM[1] : (langM ? langM[1] : 'HLS Subtitle')) + ' (HLS)',
        lang: langM ? langM[1] : 'auto',
        url: fullUrl,
        format: 'hls_sub'
      });
    }
  }

  async function loadHlsSubtitleTrack(playlistUrl) {
    const text = await fetchRemoteText(playlistUrl);
    if (!text) return [];
    if (text.trim().startsWith('WEBVTT')) return parseAnySubtitle(text, 'vtt');
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    const segUrls = lines.map((l) => resolveUrl(l, playlistUrl)).slice(0, 80);
    const allCues = [];
    for (let i = 0; i < segUrls.length; i += 5) {
      const batch = segUrls.slice(i, i + 5);
      const texts = await Promise.all(batch.map((u) => fetchRemoteText(u).catch(() => '')));
      for (let k = 0; k < texts.length; k++) {
        if (texts[k]) {
          const part = parseVttOrSrt(texts[k]);
          for (let j = 0; j < part.length; j++) allCues.push(part[j]);
        }
      }
    }
    return mergeAndNormalizeCues(allCues);
  }

  function extractDashSubtitleTracks(mpdText, baseUrl) {
    const adRe = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
    let m;
    while ((m = adRe.exec(mpdText)) !== null) {
      const attrs = m[1] || '';
      const inner = m[2] || '';
      if (!/contentType=["']text["']|mimeType=["'](?:text\/vtt|application\/ttml)/i.test(attrs + ' ' + inner)) continue;
      const langM = attrs.match(/\blang=["']([^"']+)["']/i);
      const urlM = inner.match(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/i);
      if (!urlM) continue;
      const fullUrl = resolveUrl(urlM[1].trim(), baseUrl);
      registerTrack({
        label: (langM ? langM[1] : 'DASH') + ' (MPD)',
        lang: langM ? langM[1] : 'auto',
        url: fullUrl,
        format: 'vtt'
      });
    }
  }

  function deepScanUrls(obj, baseUrl, found, depth) {
    if (!obj || depth > 7) return;
    if (typeof obj === 'string') {
      if (/^https?:\/\/.+\.(?:vtt|webvtt|srt|ass|ssa|bcc)(?:\?|$)/i.test(obj) || /\/video-captions-webvtt\//i.test(obj)) {
        found.push({ url: obj, lang: 'auto', label: 'Phụ đề phát hiện' });
      }
      return;
    }
    if (Array.isArray(obj)) {
      for (let i = 0; i < Math.min(obj.length, 60); i++) deepScanUrls(obj[i], baseUrl, found, depth + 1);
      return;
    }
    if (typeof obj === 'object') {
      const u = obj.subtitle_url || obj.sideLoadCaptionsUrl || obj.captions_url || obj.captionsUrl || obj.video_subtitles_uri || obj.file || obj.src || obj.url;
      if (typeof u === 'string' && (/\.(?:vtt|webvtt|srt|ass|json|bcc)(?:\?|$)/i.test(u) || obj.subtitle_url || obj.sideLoadCaptionsUrl || obj.captions_url || /captions|subtitle/i.test(String(obj.kind || '')) || (obj.key && obj.title && /^https?:\/\//i.test(u)))) {
        const full = u.startsWith('//') ? 'https:' + u : resolveUrl(u, baseUrl);
        if (/^https?:\/\//i.test(full)) {
          found.push({
            url: full,
            lang: obj.lan || obj.srclang || obj.lang || obj.key || obj.locale_id || obj.language || 'auto',
            label: obj.lan_doc || obj.label || obj.title || obj.locale_id || obj.lang || 'Phụ đề'
          });
        }
      }
      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = obj[k];
        if (k === 'manifest' || k === 'manifest_xml' || k === 'dashManifestXml' || k === 'dash_manifest' || k === 'video_dash_manifest') {
          if (typeof v === 'string' && v.includes('<MPD')) extractDashSubtitleTracks(v, baseUrl);
        } else if (typeof v === 'object' || typeof v === 'string') {
          deepScanUrls(v, baseUrl, found, depth + 1);
        }
      }
    }
  }

  function handleCapturedPayload(detail) {
    if (!detail || !detail.body) return;
    const { ruleId, url, body } = detail;

    if (ruleId === 'vtt' || ruleId === 'srt' || ruleId === 'ass' || ruleId === 'timedtext') {
      const parsed = parseAnySubtitle(body, ruleId === 'timedtext' ? 'auto' : ruleId);
      if (parsed.length) {
        let lang = 'auto';
        try {
          const u = new URL(url);
          lang = u.searchParams.get('tlang') || u.searchParams.get('lang') || 'auto';
        } catch (e) {}
        registerTrack({
          url,
          lang,
          label: (lang !== 'auto' ? lang.toUpperCase() : ruleId.toUpperCase()) + ' (' + parsed.length + ' câu)',
          format: ruleId,
          cues: parsed
        });
      }
      return;
    }

    if (ruleId === 'm3u8') { extractHlsSubtitleTracks(body, url); return; }
    if (ruleId === 'mpd') { extractDashSubtitleTracks(body, url); return; }

    if (ruleId === 'wistia') {
      const parsed = parseJsonSubtitles(body);
      if (parsed.length) registerTrack({ url, lang: 'auto', label: 'Wistia (' + parsed.length + ' câu)', format: 'json', cues: parsed });
      return;
    }

    if (ruleId === 'wistia_id') {
      try {
        const d = JSON.parse(body);
        if (d.hashedId) registerTrack({ url: 'https://fast.wistia.com/embed/captions/' + d.hashedId + '.json', lang: 'auto', label: 'Wistia Captions', format: 'json' });
      } catch (e) {}
      return;
    }

    if (ruleId === 'bilibili_ids') {
      try {
        const d = JSON.parse(body);
        if (d.aid && d.cid) {
          const apiUrl = 'https://api.bilibili.com/x/player/wbi/v2?aid=' + d.aid + '&cid=' + d.cid;
          fetchRemoteText(apiUrl).then((txt) => {
            if (txt) handleCapturedPayload({ ruleId: 'bilibili', url: apiUrl, body: txt });
          }).catch(() => {});
        }
      } catch (e) {}
      return;
    }

    if (ruleId === 'bilibili_intl_id') {
      try {
        const d = JSON.parse(body);
        if (d.id) {
          const param = d.isEp ? ('ep_id=' + d.id) : ('aid=' + d.id);
          const apiUrl = 'https://api.bilibili.tv/intl/gateway/web/v2/subtitle?s_locale=vi_VN&platform=web&' + param;
          fetchRemoteText(apiUrl).then((txt) => {
            if (txt) handleCapturedPayload({ ruleId: 'bilibili_intl', url: apiUrl, body: txt });
          }).catch(() => {});
        }
      } catch (e) {}
      return;
    }

    try {
      const json = JSON.parse(body);
      if (Array.isArray(json.body) && json.body.length && json.body[0].content !== undefined) {
        const parsed = parseJsonSubtitles(json);
        if (parsed.length) {
          registerTrack({ url, lang: 'auto', label: 'Bilibili (' + parsed.length + ' câu)', format: 'json', cues: parsed });
        }
        return;
      }
      if (ruleId === 'bilibili_intl' && json.data && Array.isArray(json.data.subtitles)) {
        json.data.subtitles.forEach((s) => {
          if (s && s.url) {
            const full = s.url.startsWith('//') ? 'https:' + s.url : s.url;
            registerTrack({
              url: full,
              lang: s.key || 'auto',
              label: (s.title || s.key || 'Bilibili.tv') + ' (Bili)',
              format: /\.vtt(?:\?|$)/i.test(full) ? 'vtt' : (/\.srt(?:\?|$)/i.test(full) ? 'srt' : 'json')
            });
          }
        });
        return;
      }
      if (ruleId === 'twitter') {
        const m3u8s = body.match(/https?:\\\/\\\/[^"'\s]+\.m3u8[^"'\s]*/g) || body.match(/https?:\/\/[^"'\s]+\.m3u8[^"'\s]*/g) || [];
        const uniq = Array.from(new Set(m3u8s.map((x) => x.replace(/\\\//g, '/')))).slice(0, 3);
        uniq.forEach((mUrl) => {
          fetchRemoteText(mUrl).then((txt) => {
            if (txt && txt.includes('TYPE=SUBTITLES')) extractHlsSubtitleTracks(txt, mUrl);
          }).catch(() => {});
        });
        return;
      }

      const found = [];
      deepScanUrls(json, url, found, 0);
      for (let i = 0; i < found.length; i++) {
        registerTrack({
          url: found[i].url,
          lang: found[i].lang,
          label: found[i].label,
          format: /\.json(?:\?|$)|\.bcc(?:\?|$)/i.test(found[i].url) ? 'json' : 'auto'
        });
      }
    } catch (e) {}
  }

  function scanVideoTracks(video) {
    if (!video) return;
    try {
      const trackEls = video.querySelectorAll ? video.querySelectorAll('track') : [];
      for (let i = 0; i < trackEls.length; i++) {
        const el = trackEls[i];
        if (el.closest && el.closest('mux-player')) continue;
        const kind = (el.getAttribute('kind') || el.kind || 'subtitles').toLowerCase();
        if (kind !== 'subtitles' && kind !== 'captions') continue;
        const src = el.getAttribute('src') || el.src || '';
        if (src && /^https?:\/\//i.test(resolveUrl(src, location.href))) {
          registerTrack({
            url: resolveUrl(src, location.href),
            lang: (el.getAttribute('srclang') || el.srclang || 'auto').trim(),
            label: (el.getAttribute('label') || el.label || el.srclang || 'HTML5 Track').trim(),
            format: 'vtt'
          });
        }
      }
    } catch (e) {}

    try {
      const tts = video.textTracks;
      if (tts && tts.length) {
        for (let i = 0; i < tts.length; i++) {
          const tt = tts[i];
          if (!tt || (tt.kind !== 'subtitles' && tt.kind !== 'captions')) continue;
          const id = 'dom_tt_' + i + '_' + (tt.language || 'auto');
          if (seenUrls.has(id)) continue;
          if (tt.mode === 'disabled') {
            try { tt.mode = 'hidden'; } catch (e) {}
          }
          const readLiveCues = () => {
            if (!tt.cues || !tt.cues.length) return;
            const arr = [];
            for (let k = 0; k < tt.cues.length; k++) {
              const c = tt.cues[k];
              const txt = cleanCueText(c.text || '');
              if (txt && c.endTime > c.startTime) arr.push({ start: c.startTime, end: c.endTime, text: txt });
            }
            if (arr.length) {
              registerTrack({
                id,
                lang: tt.language || 'auto',
                label: (tt.label || tt.language || 'Track #' + (i + 1)) + ' (DOM)',
                format: 'vtt',
                cues: mergeAndNormalizeCues(arr)
              });
            }
          };
          readLiveCues();
          tt.addEventListener('cuechange', readLiveCues);
        }
      }
    } catch (e) {}
  }

  async function selectTrack(trackId, silent) {
    const trk = tracks.find((t) => t.id === trackId);
    if (!trk) return;
    selectedTrackId = trk.id;
    renderTrackSelect();
    setStatus('loading', 'Đang tải phụ đề...');

    try {
      if (!trk.cues) {
        if (trk.format === 'hls_sub') {
          trk.cues = await loadHlsSubtitleTrack(trk.url);
        } else {
          const txt = await fetchRemoteText(trk.url, trk.headers);
          trk.cues = parseAnySubtitle(txt, trk.format);
        }
      }
      cues = (trk.cues || []).map((c) => ({ start: c.start, end: c.end, text: c.text, trans: c.trans || '' }));
      translatingRanges.clear();
      currentCueIdx = -1;
      lastSpokenIdx = -1;
      clearAudioCache();

      if (!cues.length) {
        setStatus('error', 'Track không có dữ liệu');
        return;
      }

      setStatus(dubActive ? 'playing' : 'idle', cues.length + ' câu sẵn sàng');
      const curT = activeVideo ? (Number(activeVideo.currentTime) || 0) : 0;
      const startIdx = findCueIndex(curT);
      await ensureTranslatedWindow(Math.max(0, startIdx), trk.lang);
      updateOverlayAtTime(curT);
      if (dubActive && activeVideo && !activeVideo.paused && !silent) {
        onVideoTimeUpdate();
      }
    } catch (e) {
      setStatus('error', 'Lỗi nạp phụ đề');
    }
  }

  async function ensureTranslatedWindow(centerIdx, sourceLang) {
    if (!cues.length) return;
    const trk = tracks.find((t) => t.id === selectedTrackId);
    const srcLang = sourceLang || (trk && trk.lang) || 'auto';
    const sameLang = baseLang(srcLang) && baseLang(srcLang) === baseLang(cfg.targetLang);

    const chunkSize = 20;
    const chunkStart = Math.floor(centerIdx / chunkSize) * chunkSize;
    const chunksToLoad = [chunkStart, chunkStart + chunkSize];

    for (let ci = 0; ci < chunksToLoad.length; ci++) {
      const s = chunksToLoad[ci];
      if (s >= cues.length) continue;
      const key = selectedTrackId + '|' + cfg.targetLang + '|' + s;
      if (translatingRanges.has(key)) continue;
      const slice = cues.slice(s, Math.min(cues.length, s + chunkSize));
      if (slice.every((c) => c.trans)) continue;
      translatingRanges.add(key);

      if (sameLang) {
        for (let k = 0; k < slice.length; k++) slice[k].trans = slice[k].text;
        continue;
      }

      const texts = slice.map((c) => c.text);
      const res = await sendBg({
        action: 'YTM_UNI_TRANSLATE',
        texts,
        sourceLang: srcLang,
        targetLang: cfg.targetLang
      });
      if (res && res.success && Array.isArray(res.translations)) {
        for (let k = 0; k < slice.length; k++) {
          slice[k].trans = res.translations[k] || slice[k].text;
        }
        if (activeVideo) updateOverlayAtTime(Number(activeVideo.currentTime) || 0);
      } else {
        translatingRanges.delete(key);
      }
    }
  }

  // ============================================================================
  // Audio Engine: Autoplay Unlock, Dual-Speed Sync, L-R Vocal Removal, X Mute
  // ============================================================================
  function unlockAudio() {
    try {
      if (!ttsAudio) {
        ttsAudio = new Audio();
        ttsAudio.preload = 'auto';
        ttsAudio.preservesPitch = true;
      }
      if (!ttsAudio.__ytmUnlocked) {
        ttsAudio.__ytmUnlocked = true;
        ttsAudio.src = SILENT_WAV;
        const p = ttsAudio.play();
        ttsAudio.pause();
        if (p && p.catch) p.catch(() => {});
      }
      if (activeVideo && webAudioMap.has(activeVideo)) {
        const wa = webAudioMap.get(activeVideo);
        if (wa && wa.ctx && wa.ctx.state === 'suspended') wa.ctx.resume().catch(() => {});
      }
    } catch (e) {}
  }

  function clearAudioCache() {
    audioCache.forEach((v) => { try { URL.revokeObjectURL(v.url); } catch (e) {} });
    audioCache.clear();
    inflightTts.clear();
  }

  function base64ToBlobUrl(b64, mime) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: mime || 'audio/mpeg' });
    return URL.createObjectURL(blob);
  }

  async function prefetchTts(idx) {
    if (idx < 0 || idx >= cues.length) return null;
    const cue = cues[idx];
    const text = (cue.trans || cue.text || '').trim();
    if (!text) return null;
    const key = cfg.voiceName + '|' + text;
    if (audioCache.has(key)) return audioCache.get(key);
    if (inflightTts.has(key)) return inflightTts.get(key);

    const prom = (async () => {
      const res = await sendBg({ action: 'YTM_UNI_TTS', text, voiceName: cfg.voiceName });
      if (!res || !res.success || !res.audioData) return null;
      const url = base64ToBlobUrl(res.audioData, res.mimeType);
      const entry = { url };
      audioCache.set(key, entry);
      if (audioCache.size > MAX_AUDIO_CACHE) {
        const oldestKey = audioCache.keys().next().value;
        const old = audioCache.get(oldestKey);
        if (old && old.url) { try { URL.revokeObjectURL(old.url); } catch (e) {} }
        audioCache.delete(oldestKey);
      }
      return entry;
    })().finally(() => { inflightTts.delete(key); });

    inflightTts.set(key, prom);
    return prom;
  }

  // Check if video can safely be routed into Web Audio API without CORS silence
  function unroutableReason(v) {
    if (!v || !(v instanceof HTMLMediaElement)) return 'not_media_element';
    if (v.srcObject) return null;
    const src = v.currentSrc || v.src || '';
    if (!src) return 'empty_src';
    if (src.startsWith('blob:') || src.startsWith('data:')) return null;
    try {
      const u = new URL(src, location.href);
      if (u.origin === location.origin) return null;
      if (v.crossOrigin !== null && v.crossOrigin !== '') return null;
      return 'cross_origin_tainted';
    } catch (e) {
      return 'invalid_url';
    }
  }

  function ensureVocalRemovalGraph(v) {
    if (!v || !cfg.vocalRemoval) return null;
    if (webAudioMap.has(v)) return webAudioMap.get(v);
    if (unroutableReason(v)) return null;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      const ctx = new Ctx();
      const src = ctx.createMediaElementSource(v);
      const directGain = ctx.createGain();
      directGain.gain.value = 1.0;

      // Center-channel vocal removal: (L * +0.9) + (R * -0.9) -> mono sideGain
      const splitter = ctx.createChannelSplitter(2);
      const leftGain = ctx.createGain();
      const rightGain = ctx.createGain();
      const sideGain = ctx.createGain();
      leftGain.gain.value = 0.9;
      rightGain.gain.value = -0.9;
      sideGain.gain.value = 0.0;

      src.connect(directGain);
      directGain.connect(ctx.destination);

      src.connect(splitter);
      splitter.connect(leftGain, 0);
      splitter.connect(rightGain, 1);
      leftGain.connect(sideGain);
      rightGain.connect(sideGain);
      sideGain.connect(ctx.destination);

      const graph = { ctx, src, directGain, sideGain, active: false };
      webAudioMap.set(v, graph);
      return graph;
    } catch (e) {
      return null;
    }
  }

  function setVocalRemovalActive(v, enable) {
    const g = webAudioMap.get(v) || (enable ? ensureVocalRemovalGraph(v) : null);
    if (!g) return false;
    try {
      if (g.ctx.state === 'suspended') g.ctx.resume().catch(() => {});
      const now = g.ctx.currentTime;
      const duckRatio = Math.max(0.15, Math.min(1, (Number(cfg.videoVolume) || 0) / 100));
      g.directGain.gain.cancelScheduledValues(now);
      g.sideGain.gain.cancelScheduledValues(now);
      g.directGain.gain.setValueAtTime(g.directGain.gain.value, now);
      g.sideGain.gain.setValueAtTime(g.sideGain.gain.value, now);
      if (enable) {
        g.directGain.gain.linearRampToValueAtTime(0.0, now + 0.04);
        g.sideGain.gain.linearRampToValueAtTime(Math.max(0.35, duckRatio), now + 0.04);
      } else {
        g.directGain.gain.linearRampToValueAtTime(1.0, now + 0.04);
        g.sideGain.gain.linearRampToValueAtTime(0.0, now + 0.04);
      }
      g.active = enable;
      return true;
    } catch (e) {
      return false;
    }
  }

  function toggleXMobileMute(shouldMute) {
    if (HOST !== 'x.com' && HOST !== 'twitter.com' && !HOST.endsWith('.x.com') && !HOST.endsWith('.twitter.com')) return false;
    try {
      const btn = document.querySelector('button[data-testid^="immersive-tweet-mute-button-"]');
      if (!btn) return false;
      const label = (btn.getAttribute('aria-label') || '').toLowerCase();
      const currentlyMuted = /unmute|bật tiếng|tắt tắt tiếng/.test(label);
      if (shouldMute && !currentlyMuted) {
        btn.click();
        xMutedByExt = true;
        return true;
      }
      if (!shouldMute && xMutedByExt && currentlyMuted) {
        btn.click();
        xMutedByExt = false;
        return true;
      }
    } catch (e) {}
    return false;
  }

  function setSafeVideoVolume(v, vol) {
    if (!v) return;
    const clamped = Math.max(0, Math.min(1, vol));
    const safeVol = clamped < MIN_AUDIBLE_VOL ? MIN_AUDIBLE_VOL : clamped;
    lastSetVol = safeVol;
    try {
      if (v.muted && clamped < MIN_AUDIBLE_VOL) {
        v.muted = false;
      }
      v.volume = safeVol;
    } catch (e) {}
  }

  function smoothRampVideoVolume(targetVol, durationMs) {
    if (!activeVideo) return;
    if (duckTimer) { clearInterval(duckTimer); duckTimer = null; }
    const startVol = Number.isFinite(activeVideo.volume) ? activeVideo.volume : 1.0;
    const clampedTarget = Math.max(0, Math.min(1, targetVol));
    if (Math.abs(startVol - clampedTarget) < 0.01) {
      setSafeVideoVolume(activeVideo, clampedTarget);
      return;
    }
    const steps = 10;
    const stepMs = Math.max(12, Math.round((durationMs || 160) / steps));
    let step = 0;
    duckTimer = setInterval(() => {
      step++;
      if (!activeVideo) { clearInterval(duckTimer); duckTimer = null; return; }
      const next = step >= steps ? clampedTarget : startVol + (clampedTarget - startVol) * (step / steps);
      setSafeVideoVolume(activeVideo, next);
      if (step >= steps) {
        clearInterval(duckTimer);
        duckTimer = null;
      }
    }, stepMs);
  }

  function applyDuck(ducking) {
    if (!activeVideo) return;
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    if (ducking) {
      isDucked = true;
      if (cfg.vocalRemoval && setVocalRemovalActive(activeVideo, true)) {
        return;
      }
      const targetPct = Number(cfg.videoVolume) || 0;
      if (targetPct === 0 && toggleXMobileMute(true)) {
        return;
      }
      const target = Math.max(0, Math.min(1, targetPct / 100));
      smoothRampVideoVolume(Math.min(userBaseVol, target), 140);
    } else if (isDucked) {
      graceTimer = setTimeout(() => {
        graceTimer = null;
        if (!isSpeaking) {
          isDucked = false;
          if (webAudioMap.has(activeVideo)) setVocalRemovalActive(activeVideo, false);
          toggleXMobileMute(false);
          smoothRampVideoVolume(userBaseVol, 380);
          restoreVideoRate();
        }
      }, 600);
    }
  }

  function setExtVideoRate(rate) {
    if (!activeVideo || !cfg.dualSpeedSync) return;
    const clamped = Math.max(0.75, Math.min(1.25, rate));
    const tagged = Number(clamped.toFixed(3)) + EXT_RATE_TAG;
    lastExtRate = tagged;
    try { activeVideo.playbackRate = tagged; } catch (e) {}
  }

  function restoreVideoRate() {
    if (!activeVideo || lastExtRate === null) return;
    const target = Math.max(0.5, Math.min(2.0, userBaseRate || 1.0));
    lastExtRate = null;
    try {
      if (Math.abs((activeVideo.playbackRate || 1) - target) > 0.002) {
        activeVideo.playbackRate = target;
      }
    } catch (e) {}
  }

  function stopSpeaking(immediateRestore) {
    playToken++;
    isSpeaking = false;
    if (ttsAudio) {
      try { ttsAudio.pause(); } catch (e) {}
    }
    if (speechFallbackActive && window.speechSynthesis) {
      speechFallbackActive = false;
      try { window.speechSynthesis.cancel(); } catch (e) {}
    }
    if (immediateRestore) {
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      isDucked = false;
      if (activeVideo && webAudioMap.has(activeVideo)) setVocalRemovalActive(activeVideo, false);
      toggleXMobileMute(false);
      smoothRampVideoVolume(userBaseVol, 180);
      restoreVideoRate();
    } else {
      applyDuck(false);
    }
  }

  // Dual-speed sync: splits deficit c = (h - u) / 2 between slowing video (0.75-1.25x) & speeding TTS (0.9-1.5x)
  function calcDualSyncRates(ttsDurSec, cue, nextCue) {
    const baseVRate = Math.max(0.5, Math.min(2.0, userBaseRate || 1.0));
    const u = Math.max(0.8, Math.min(1.8, Number(cfg.speechSpeed) || 1.2));
    const now = (activeVideo ? (Number(activeVideo.currentTime) || 0) : cue.start) - cfg.offsetSec;
    const subDur = Math.max(0.45, cue.end - Math.max(cue.start, now));
    const nextGap = nextCue ? Math.max(0, Math.min(1.6, nextCue.start - cue.end)) : 0.9;
    const availRealSec = Math.max(0.35, (subDur + Math.min(nextGap, 0.75)) / baseVRate);
    const h = ttsDurSec / availRealSec; // raw TTS speed needed if video stays at baseVRate

    if (!cfg.dualSpeedSync) {
      const ttsRate = Math.max(0.85, Math.min(1.85, Number(Math.max(u * baseVRate, h).toFixed(2))));
      return { ttsRate, videoRate: null };
    }

    if (h <= u) {
      return { ttsRate: Math.max(0.9, Math.min(1.5, Number(u.toFixed(2)))), videoRate: baseVRate };
    }
    const c = (h - u) / 2;
    const ttsRate = Math.max(0.9, Math.min(1.5, Number((u + c).toFixed(2))));
    // Compute compensating video slowdown so total spoken time matches cue window
    const remainingRatio = ttsRate / Math.max(0.1, h);
    const videoRate = Math.max(0.75, Math.min(1.25, Number((baseVRate * remainingRatio).toFixed(3))));
    return { ttsRate, videoRate };
  }

  function speakViaWebSpeech(text, rate, token) {
    return new Promise((resolve) => {
      if (!window.speechSynthesis) { resolve(false); return; }
      try {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(applyPronRulesLocal(text));
        u.lang = cfg.targetLang === 'vi' ? 'vi-VN' : cfg.targetLang;
        u.rate = Math.max(0.8, Math.min(1.8, rate));
        const voices = window.speechSynthesis.getVoices() || [];
        const base = baseLang(cfg.targetLang);
        const match = voices.find((v) => baseLang(v.lang) === base);
        if (match) u.voice = match;
        let started = false;
        const wd = setTimeout(() => { if (!started) { try { window.speechSynthesis.cancel(); } catch (e) {} resolve(false); } }, 1600);
        u.onstart = () => {
          started = true;
          clearTimeout(wd);
          if (token === playToken) { isSpeaking = true; speechFallbackActive = true; applyDuck(true); }
        };
        u.onend = () => {
          clearTimeout(wd);
          speechFallbackActive = false;
          if (token === playToken) { isSpeaking = false; applyDuck(false); }
          resolve(true);
        };
        u.onerror = () => {
          clearTimeout(wd);
          speechFallbackActive = false;
          if (token === playToken) { isSpeaking = false; applyDuck(false); }
          resolve(false);
        };
        window.speechSynthesis.speak(u);
      } catch (e) { resolve(false); }
    });
  }

  async function speakCue(idx) {
    if (!dubActive || !activeVideo || activeVideo.paused) return;
    if (idx < 0 || idx >= cues.length) return;
    const cue = cues[idx];
    if (!cue.trans) await ensureTranslatedWindow(idx);
    const text = (cue.trans || cue.text || '').trim();
    if (!text) return;

    playToken++;
    const myToken = playToken;
    lastSpokenIdx = idx;

    prefetchTts(idx + 1).catch(() => {});
    prefetchTts(idx + 2).catch(() => {});

    const entry = await prefetchTts(idx);
    if (myToken !== playToken || !dubActive || !activeVideo || activeVideo.paused) return;

    const nextCue = cues[idx + 1] || null;
    if (!entry || !entry.url) {
      await speakViaWebSpeech(text, Number(cfg.speechSpeed) || 1.2, myToken);
      return;
    }

    if (!ttsAudio) {
      ttsAudio = new Audio();
      ttsAudio.preload = 'auto';
    }
    ttsAudio.preservesPitch = true;
    ttsAudio.src = entry.url;

    const loaded = await new Promise((resolve) => {
      if (Number.isFinite(ttsAudio.duration) && ttsAudio.duration > 0) { resolve(true); return; }
      let done = false;
      const finish = (ok) => { if (done) return; done = true; cleanup(); resolve(ok); };
      const onMeta = () => finish(true);
      const onErr = () => finish(false);
      const t = setTimeout(() => finish(false), 4000);
      const cleanup = () => {
        clearTimeout(t);
        ttsAudio.removeEventListener('loadedmetadata', onMeta);
        ttsAudio.removeEventListener('error', onErr);
      };
      ttsAudio.addEventListener('loadedmetadata', onMeta, { once: true });
      ttsAudio.addEventListener('error', onErr, { once: true });
    });

    if (myToken !== playToken || !dubActive || !activeVideo || activeVideo.paused) return;
    if (!loaded || !Number.isFinite(ttsAudio.duration) || ttsAudio.duration <= 0) {
      await speakViaWebSpeech(text, Number(cfg.speechSpeed) || 1.2, myToken);
      return;
    }

    const rates = calcDualSyncRates(ttsAudio.duration, cue, nextCue);
    ttsAudio.playbackRate = rates.ttsRate;
    ttsAudio.preservesPitch = true;
    if (rates.videoRate !== null && Math.abs(rates.videoRate - userBaseRate) > 0.02) {
      setExtVideoRate(rates.videoRate);
    } else {
      restoreVideoRate();
    }

    ttsAudio.onended = () => {
      if (myToken === playToken) {
        isSpeaking = false;
        restoreVideoRate();
        applyDuck(false);
      }
    };

    try {
      isSpeaking = true;
      applyDuck(true);
      await ttsAudio.play();
    } catch (e) {
      if (myToken === playToken) {
        isSpeaking = false;
        restoreVideoRate();
        applyDuck(false);
      }
    }
  }

  function findCueIndex(videoTime) {
    const t = videoTime - cfg.offsetSec;
    for (let i = 0; i < cues.length; i++) {
      if (t >= cues[i].start && t <= cues[i].end) return i;
      if (cues[i].start > t) break;
    }
    return -1;
  }

  function onVideoTimeUpdate() {
    if (!activeVideo) return;
    const t = Number(activeVideo.currentTime) || 0;
    const idx = findCueIndex(t);
    if (idx !== currentCueIdx) {
      currentCueIdx = idx;
      updateOverlayAtTime(t);
      if (idx >= 0) ensureTranslatedWindow(idx).catch(() => {});
    }
    if (!dubActive || activeVideo.paused || idx < 0) return;

    if (idx !== lastSpokenIdx) {
      if (isSpeaking && (t - cfg.offsetSec - cues[idx].start) < 0.35) return;
      speakCue(idx).catch(() => {});
    }
  }

  // ============================================================================
  // Deep Video Detection (Shadow DOM + Bilibili <bwp-video>) & PiP Controller
  // ============================================================================
  function collectVideosDeep(root, out, depth) {
    if (!root || depth > 6) return;
    try {
      const direct = root.querySelectorAll('video, bwp-video');
      for (let i = 0; i < direct.length; i++) {
        const el = direct[i];
        if (el.tagName === 'BWP-VIDEO' && el.shadowRoot) {
          const innerVid = el.shadowRoot.querySelector('video');
          if (innerVid) { out.push(innerVid); continue; }
        }
        out.push(el);
      }
      // Traverse open shadowRoots
      const all = root.querySelectorAll('*');
      const limit = Math.min(all.length, 600);
      for (let i = 0; i < limit; i++) {
        const sr = all[i].shadowRoot;
        if (sr && all[i].id !== 'ytm-uni-host-v31') {
          collectVideosDeep(sr, out, depth + 1);
        }
      }
    } catch (e) {}
  }

  function findPrimaryVideo() {
    const raw = [];
    collectVideosDeep(document, raw, 0);
    if (!raw.length) return null;
    // Deduplicate
    const vids = Array.from(new Set(raw));
    let best = null;
    let bestScore = -1;
    for (let i = 0; i < vids.length; i++) {
      const v = vids[i];
      const rect = v.getBoundingClientRect();
      const area = rect.width * rect.height;
      const isBwp = v.tagName === 'BWP-VIDEO';
      const hasMedia = !!(v.currentSrc || v.src || (v.readyState && v.readyState >= 1) || isBwp);
      const playable = (!v.paused ? 500000 : 0) + (v.readyState >= 1 ? 100000 : 0) + (Number.isFinite(v.duration) && v.duration > 10 ? 50000 : 0) + (hasMedia ? 20000 : 0);
      const score = area + playable;
      if (area >= 100 * 60 || (hasMedia && area >= 20 * 20) || vids.length === 1) {
        if (score > bestScore) { bestScore = score; best = v; }
      }
    }
    return best;
  }

  function resolveRealHtmlVideo(v) {
    if (!v) return null;
    if (v.tagName === 'VIDEO') return v;
    if (v.shadowRoot) {
      const inner = v.shadowRoot.querySelector('video');
      if (inner) return inner;
    }
    const all = [];
    collectVideosDeep(document, all, 0);
    return all.find((el) => el.tagName === 'VIDEO') || v;
  }

  function updatePipUiState() {
    if (!ui.pipBtn) return;
    const isPip = !!(document.pictureInPictureElement || (activeVideo && activeVideo.webkitPresentationMode === 'picture-in-picture'));
    ui.pipBtn.classList.toggle('active', isPip);
    if (ui.drawerPipBtn) {
      ui.drawerPipBtn.textContent = isPip ? 'Thoát PiP' : 'Mở hình trong hình (PiP)';
    }
  }

  async function togglePictureInPicture() {
    const v = resolveRealHtmlVideo(activeVideo || findPrimaryVideo());
    if (!v) {
      setStatus('error', 'Không tìm thấy thẻ video để bật PiP');
      return false;
    }
    try {
      // Remove site-level PiP locks (common on Bilibili & mobile players)
      try { v.removeAttribute('disablepictureinpicture'); } catch (e) {}
      try { v.disablePictureInPicture = false; } catch (e) {}

      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        updatePipUiState();
        return true;
      }
      if (typeof v.requestPictureInPicture === 'function') {
        await v.requestPictureInPicture();
        updatePipUiState();
        return true;
      }
      if (typeof v.webkitSetPresentationMode === 'function') {
        const nextMode = v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture';
        v.webkitSetPresentationMode(nextMode);
        updatePipUiState();
        return true;
      }
      setStatus('error', 'Trình phát này (vd: bwp-video canvas) không hỗ trợ PiP');
      return false;
    } catch (e) {
      setStatus('error', 'Hãy bấm phát video trước rồi chạm lại PiP');
      return false;
    }
  }

  function onVideoPause() { stopSpeaking(true); }
  function onVideoSeeking() {
    stopSpeaking(false);
    lastSpokenIdx = -1;
    if (activeVideo) updateOverlayAtTime(Number(activeVideo.currentTime) || 0);
  }
  function onVideoVolumeChange() {
    if (!activeVideo) return;
    if (lastSetVol !== null && Math.abs((activeVideo.volume || 0) - lastSetVol) < 0.02) return;
    if (!isDucked && Number.isFinite(activeVideo.volume)) userBaseVol = activeVideo.volume;
  }
  function onVideoRateChange() {
    if (!activeVideo) return;
    const r = Number(activeVideo.playbackRate) || 1.0;
    // Ignore rate changes tagged with +0.001 by this extension
    if (lastExtRate !== null && Math.abs(r - lastExtRate) < 0.0005) return;
    userBaseRate = r;
    if (isSpeaking && ttsAudio && currentCueIdx >= 0 && cues[currentCueIdx]) {
      const rates = calcDualSyncRates(ttsAudio.duration || 2, cues[currentCueIdx], cues[currentCueIdx + 1]);
      ttsAudio.preservesPitch = true;
      ttsAudio.playbackRate = rates.ttsRate;
    }
  }

  function detachVideo() {
    if (!activeVideo) return;
    stopSpeaking(true);
    try {
      activeVideo.removeEventListener('timeupdate', onVideoTimeUpdate);
      activeVideo.removeEventListener('pause', onVideoPause);
      activeVideo.removeEventListener('ended', onVideoPause);
      activeVideo.removeEventListener('seeking', onVideoSeeking);
      activeVideo.removeEventListener('volumechange', onVideoVolumeChange);
      activeVideo.removeEventListener('ratechange', onVideoRateChange);
      activeVideo.removeEventListener('enterpictureinpicture', updatePipUiState);
      activeVideo.removeEventListener('leavepictureinpicture', updatePipUiState);
    } catch (e) {}
    if (resizeObs) { try { resizeObs.disconnect(); } catch (e) {} resizeObs = null; }
    activeVideo = null;
  }

  function attachVideo(v) {
    if (v === activeVideo) return;
    detachVideo();
    activeVideo = v;
    if (!activeVideo) return;

    userBaseVol = Number.isFinite(v.volume) ? v.volume : 1.0;
    userBaseRate = Number.isFinite(v.playbackRate) ? v.playbackRate : 1.0;
    try {
      v.addEventListener('timeupdate', onVideoTimeUpdate);
      v.addEventListener('pause', onVideoPause);
      v.addEventListener('ended', onVideoPause);
      v.addEventListener('seeking', onVideoSeeking);
      v.addEventListener('volumechange', onVideoVolumeChange);
      v.addEventListener('ratechange', onVideoRateChange);
      v.addEventListener('enterpictureinpicture', updatePipUiState);
      v.addEventListener('leavepictureinpicture', updatePipUiState);
    } catch (e) {}

    ensureShadowUI();
    scanVideoTracks(v);
    if (typeof ResizeObserver === 'function') {
      try {
        resizeObs = new ResizeObserver(() => updateDynamicFontSize());
        resizeObs.observe(v);
      } catch (e) {}
    }
    updateDynamicFontSize();
    updatePipUiState();
    window.dispatchEvent(new CustomEvent(EVENT_PROBE));
  }

  function resetForNewPage() {
    const keepDub = cfg.autoContinueDubbing && dubActive;
    stopSpeaking(true);
    dubActive = keepDub;
    tracks.length = 0;
    seenUrls.clear();
    selectedTrackId = '';
    cues = [];
    translatingRanges.clear();
    currentCueIdx = -1;
    lastSpokenIdx = -1;
    clearAudioCache();
    renderTrackSelect();
    updateOverlayText('', '');
    setStatus(dubActive ? 'loading' : 'idle', dubActive ? 'Tự nối tiếp — đang quét phụ đề...' : 'Đang quét phụ đề...');
    if (activeVideo) scanVideoTracks(activeVideo);
    window.dispatchEvent(new CustomEvent(EVENT_PROBE));
  }

  // ============================================================================
  // Safe Overlay Mounting (resolveMountParent) & Shadow DOM UI + PiP Icon
  // ============================================================================
  function resolveMountParent() {
    const fs = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.msFullscreenElement || null;
    if (fs && fs instanceof HTMLElement) {
      if (!NON_CONTAINER_TAGS.has(fs.tagName)) return fs;
      if (fs.parentElement && !NON_CONTAINER_TAGS.has(fs.parentElement.tagName)) {
        const cs = getComputedStyle(fs);
        const pcs = getComputedStyle(fs.parentElement);
        if (!(cs.position === 'absolute' && pcs.position === 'static')) {
          return fs.parentElement;
        }
      }
    }
    return document.body || document.documentElement;
  }

  function remountHost() {
    if (!shadowHost) return;
    const target = resolveMountParent();
    if (target && shadowHost.parentNode !== target) {
      target.appendChild(shadowHost);
    }
    updateDynamicFontSize();
  }

  function updateDynamicFontSize() {
    if (!ui.subBox) return;
    const refH = activeVideo ? activeVideo.getBoundingClientRect().height : window.innerHeight * 0.4;
    const basePx = Math.max(14, Math.min(30, Math.round((refH || 300) * 0.048)));
    const mainPx = Math.round(basePx * (cfg.fontScale || 1));
    const origPx = Math.max(11, Math.round(mainPx * 0.74));
    ui.subBox.style.setProperty('--ytm-main-px', mainPx + 'px');
    ui.subBox.style.setProperty('--ytm-orig-px', origPx + 'px');
    ui.subBox.style.bottom = (cfg.bottomPct || 10) + '%';
  }

  function updateOverlayText(transText, origText) {
    if (!ui.subMain || !ui.subOrig || !ui.subBox) return;
    const mode = cfg.subtitleMode || 'bilingual';
    if (mode === 'off' || (!transText && !origText)) {
      ui.subBox.style.display = 'none';
      return;
    }
    ui.subBox.style.display = 'block';
    if (mode === 'bilingual') {
      ui.subMain.textContent = transText || origText;
      ui.subMain.style.display = 'block';
      ui.subOrig.textContent = (origText && origText !== transText) ? origText : '';
      ui.subOrig.style.display = ui.subOrig.textContent ? '-webkit-box' : 'none';
    } else if (mode === 'translated') {
      ui.subMain.textContent = transText || origText;
      ui.subMain.style.display = 'block';
      ui.subOrig.style.display = 'none';
    } else if (mode === 'original') {
      ui.subMain.textContent = origText || transText;
      ui.subMain.style.display = 'block';
      ui.subOrig.style.display = 'none';
    }
  }

  function updateOverlayAtTime(t) {
    const idx = findCueIndex(t);
    if (idx < 0 || !cues[idx]) {
      updateOverlayText('', '');
      return;
    }
    updateOverlayText(cues[idx].trans || '', cues[idx].text || '');
  }

  function setStatus(kind, msg) {
    statusKind = kind;
    statusText = msg;
    if (ui.dot) ui.dot.className = 'dot ' + kind;
    if (ui.statusLabel) ui.statusLabel.textContent = msg;
    if (ui.dubBtn) {
      ui.dubBtn.classList.toggle('on', dubActive);
      ui.dubBtn.textContent = dubActive ? 'Đang lồng tiếng (BẬT)' : 'Bật lồng tiếng AI';
    }
  }

  function renderTrackSelect() {
    if (!ui.trackSel) return;
    ui.trackSel.innerHTML = '';
    if (!tracks.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Chưa phát hiện phụ đề (bật CC hoặc nạp file)';
      ui.trackSel.appendChild(opt);
      return;
    }
    for (let i = 0; i < tracks.length; i++) {
      const opt = document.createElement('option');
      opt.value = tracks[i].id;
      opt.textContent = tracks[i].label;
      if (tracks[i].id === selectedTrackId) opt.selected = true;
      ui.trackSel.appendChild(opt);
    }
  }

  function renderPronList() {
    if (!ui.pronList) return;
    ui.pronList.innerHTML = '';
    const rules = Array.isArray(cfg.pronRules) ? cfg.pronRules : [];
    if (!rules.length) {
      ui.pronList.innerHTML = '<div class="muted">Chưa có luật phát âm nào.</div>';
      return;
    }
    rules.forEach((r, idx) => {
      const row = document.createElement('div');
      row.className = 'pron-item';
      row.innerHTML = '<span><b></b> → <i></i></span><button type="button" class="del-btn">×</button>';
      row.querySelector('b').textContent = r.matchText || '';
      row.querySelector('i').textContent = r.replacementText || '';
      row.querySelector('.del-btn').addEventListener('click', () => {
        const next = cfg.pronRules.filter((_, i) => i !== idx);
        cfg.pronRules = next;
        chrome.storage.local.set({ ytmPronunciationRules: next });
        renderPronList();
      });
      ui.pronList.appendChild(row);
    });
  }

  function makeSubDraggable(el) {
    let dragging = false, startY = 0, startBottomPct = cfg.bottomPct;
    el.addEventListener('pointerdown', (e) => {
      dragging = true;
      startY = e.clientY;
      startBottomPct = cfg.bottomPct;
      try { el.setPointerCapture(e.pointerId); } catch (err) {}
      e.stopPropagation();
    });
    el.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dy = startY - e.clientY;
      const h = window.innerHeight || 600;
      cfg.bottomPct = Math.max(2, Math.min(82, Math.round(startBottomPct + (dy / h) * 100)));
      el.style.bottom = cfg.bottomPct + '%';
    });
    el.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      try { el.releasePointerCapture(e.pointerId); } catch (err) {}
      chrome.storage.local.set({ uniBottomPct: cfg.bottomPct });
    });
  }

  function makePillWrapDraggable(wrap, mainBtn, pipBtn) {
    let dragging = false, moved = false, startX = 0, startY = 0, origRight = 10, origTop = 72;
    let downTarget = null;
    wrap.addEventListener('pointerdown', (e) => {
      dragging = true;
      moved = false;
      downTarget = e.target;
      startX = e.clientX;
      startY = e.clientY;
      origRight = parseFloat(wrap.style.right) || 10;
      origTop = parseFloat(wrap.style.top) || 72;
      try { wrap.setPointerCapture(e.pointerId); } catch (err) {}
      e.stopPropagation();
    });
    wrap.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 6 || Math.abs(dy) > 6) moved = true;
      if (!moved) return;
      const nextRight = Math.max(6, Math.min(window.innerWidth - 110, origRight - dx));
      const nextTop = Math.max(8, Math.min(window.innerHeight - 48, origTop + dy));
      wrap.style.right = nextRight + 'px';
      wrap.style.top = nextTop + 'px';
    });
    wrap.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      try { wrap.releasePointerCapture(e.pointerId); } catch (err) {}
      if (!moved) {
        unlockAudio();
        if (downTarget && pipBtn.contains(downTarget)) {
          togglePictureInPicture();
        } else {
          drawerOpen = !drawerOpen;
          if (ui.drawer) ui.drawer.classList.toggle('open', drawerOpen);
        }
      }
    });
  }

  function ensureShadowUI() {
    if (shadowHost || isDomainDisabled()) return;
    // Skip tiny ad iframes unless forced
    if (window.self !== window.top && !forceUiShown && (window.innerWidth < 180 || window.innerHeight < 100)) {
      return;
    }
    const container = resolveMountParent();
    if (!container) return;

    shadowHost = document.createElement('div');
    shadowHost.id = 'ytm-uni-host-v31';
    shadowHost.style.cssText = 'position:fixed!important;inset:0!important;width:100%!important;height:100%!important;pointer-events:none!important;z-index:2147483647!important;display:block!important;';
    shadowRoot = shadowHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
        position: fixed !important; inset: 0 !important;
        width: 100% !important; height: 100% !important;
        pointer-events: none !important; z-index: 2147483647 !important;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      .sub-box {
        position: fixed; left: 5%; right: 5%; bottom: 10%;
        text-align: center; pointer-events: auto; touch-action: none;
        user-select: none; -webkit-user-select: none; cursor: grab;
        display: none; z-index: 2;
      }
      .sub-inner {
        display: inline-block; max-width: 96%; padding: 5px 12px;
        border-radius: 8px; background: rgba(10, 12, 16, 0.74);
        box-shadow: 0 2px 10px rgba(0,0,0,0.45);
      }
      .sub-main {
        color: #ffffff; font-weight: 700; font-size: var(--ytm-main-px, 18px);
        line-height: 1.3; text-wrap: balance;
        text-shadow: 0 1px 3px rgba(0,0,0,0.95);
      }
      .sub-orig {
        margin-top: 3px; color: #d1d5db; font-weight: 500;
        font-size: var(--ytm-orig-px, 13px); line-height: 1.25;
        display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
        overflow: hidden; text-wrap: balance;
      }
      .pill-wrap {
        position: fixed; top: 72px; right: 10px; pointer-events: auto;
        display: flex; align-items: center; gap: 6px;
        touch-action: none; z-index: 4;
      }
      .pill {
        display: flex; align-items: center; gap: 6px; padding: 7px 11px;
        border-radius: 999px; background: rgba(17, 24, 39, 0.88);
        border: 1px solid rgba(255,255,255,0.2); color: #fff;
        font-size: 12px; font-weight: 700; cursor: pointer;
        box-shadow: 0 4px 14px rgba(0,0,0,0.42);
        backdrop-filter: blur(8px); user-select: none; -webkit-user-select: none;
      }
      .pip-btn {
        width: 32px; height: 32px; border-radius: 50%; padding: 0;
        display: flex; align-items: center; justify-content: center;
        background: rgba(17, 24, 39, 0.88);
        border: 1px solid rgba(255,255,255,0.2); color: #fff;
        cursor: pointer; box-shadow: 0 4px 14px rgba(0,0,0,0.42);
        backdrop-filter: blur(8px);
      }
      .pip-btn.active {
        background: #2563eb; border-color: #60a5fa;
      }
      .pip-btn svg { width: 17px; height: 17px; fill: currentColor; pointer-events: none; }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #9ca3af; }
      .dot.playing { background: #10b981; box-shadow: 0 0 8px #10b981; }
      .dot.loading { background: #f59e0b; }
      .dot.error { background: #ef4444; }
      .drawer {
        position: fixed; right: 10px; bottom: 12px; width: min(344px, calc(100vw - 20px));
        max-height: 80vh; overflow-y: auto; pointer-events: auto;
        background: rgba(15, 23, 42, 0.96); color: #f8fafc;
        border: 1px solid rgba(255,255,255,0.14); border-radius: 14px;
        padding: 12px 14px; box-shadow: 0 12px 32px rgba(0,0,0,0.55);
        display: none; z-index: 5; box-sizing: border-box;
      }
      .drawer.open { display: block; }
      .hdr { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
      .hdr-title { font-size: 14px; font-weight: 800; }
      .hdr-status { font-size: 11px; color: #94a3b8; margin-top: 2px; }
      .close-btn {
        background: rgba(255,255,255,0.1); border: 0; color: #fff;
        width: 28px; height: 28px; border-radius: 50%; font-size: 16px; cursor: pointer;
      }
      .dub-btn {
        width: 100%; padding: 10px 12px; border: 0; border-radius: 10px;
        background: #2563eb; color: #fff; font-size: 13px; font-weight: 700;
        cursor: pointer; margin-bottom: 8px;
      }
      .dub-btn.on { background: #059669; }
      .sec { margin-bottom: 9px; }
      .lbl { display: flex; justify-content: space-between; font-size: 11px; color: #cbd5e1; margin-bottom: 4px; font-weight: 600; }
      select, input[type="text"] {
        width: 100%; box-sizing: border-box; padding: 7px 8px; border-radius: 8px;
        border: 1px solid rgba(255,255,255,0.16); background: #1e293b; color: #fff; font-size: 12px;
      }
      input[type="range"] { width: 100%; accent-color: #3b82f6; }
      .row { display: flex; gap: 6px; align-items: center; }
      .btn-sm {
        flex: 1; padding: 6px 8px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15);
        background: #1e293b; color: #e2e8f0; font-size: 11px; font-weight: 600; cursor: pointer;
      }
      .btn-sm.primary { background: #1d4ed8; border-color: #3b82f6; color: #fff; }
      .btn-sm.danger { border-color: rgba(239,68,68,0.45); color: #fca5a5; }
      .chk-row {
        display: flex; align-items: center; justify-content: space-between;
        font-size: 11.5px; color: #e2e8f0; padding: 4px 0; gap: 8px;
      }
      .chk-row input[type="checkbox"] { width: 16px; height: 16px; accent-color: #3b82f6; }
      .pron-box { margin-top: 6px; padding-top: 8px; border-top: 1px solid rgba(255,255,255,0.1); }
      .pron-list { max-height: 90px; overflow-y: auto; margin-top: 6px; }
      .pron-item {
        display: flex; justify-content: space-between; align-items: center;
        font-size: 11px; padding: 3px 6px; background: rgba(255,255,255,0.06);
        border-radius: 6px; margin-bottom: 4px;
      }
      .del-btn { background: transparent; border: 0; color: #f87171; font-size: 14px; cursor: pointer; }
      .muted { font-size: 11px; color: #64748b; }
    `;
    shadowRoot.appendChild(style);

    // Bilingual Subtitle Box
    const subBox = document.createElement('div');
    subBox.className = 'sub-box';
    subBox.innerHTML = '<div class="sub-inner"><div class="sub-main"></div><div class="sub-orig"></div></div>';
    shadowRoot.appendChild(subBox);
    ui.subBox = subBox;
    ui.subMain = subBox.querySelector('.sub-main');
    ui.subOrig = subBox.querySelector('.sub-orig');
    makeSubDraggable(subBox);

    // Floating Pill + PiP Icon Bar
    const pillWrap = document.createElement('div');
    pillWrap.className = 'pill-wrap';
    pillWrap.innerHTML = `
      <div class="pill" id="mainPill"><span class="dot idle"></span><span>YT·V31</span></div>
      <button type="button" class="pip-btn" id="pipBtn" title="Picture in Picture" aria-label="Picture in Picture">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 7h-8v6h8V7zm2-4H3c-1.1 0-2 .9-2 2v14c0 1.1.9 1.98 2 1.98h18c1.1 0 2-.88 2-1.98V5c0-1.1-.9-2-2-2zm0 16.01H3V4.98h18v14.03z"/></svg>
      </button>
    `;
    shadowRoot.appendChild(pillWrap);
    ui.pillWrap = pillWrap;
    ui.pill = pillWrap.querySelector('#mainPill');
    ui.pipBtn = pillWrap.querySelector('#pipBtn');
    ui.dot = pillWrap.querySelector('.dot');
    makePillWrapDraggable(pillWrap, ui.pill, ui.pipBtn);

    // Quick Drawer
    const drawer = document.createElement('div');
    drawer.className = 'drawer';
    drawer.innerHTML = `
      <div class="hdr">
        <div>
          <div class="hdr-title">YouTranslate Universal v31</div>
          <div class="hdr-status" id="st"></div>
        </div>
        <button type="button" class="close-btn" id="cls">×</button>
      </div>
      <button type="button" class="dub-btn" id="dub">Bật lồng tiếng AI</button>
      <div class="row" style="margin-bottom:10px">
        <button type="button" class="btn-sm primary" id="drawerPipBtn">Mở hình trong hình (PiP)</button>
        <button type="button" class="btn-sm" id="rescanBtn">Quét lại</button>
      </div>
      <div class="sec">
        <div class="lbl"><span>Nguồn phụ đề</span><span id="hostTag"></span></div>
        <select id="trk"></select>
        <div class="row" style="margin-top:6px">
          <button type="button" class="btn-sm" id="uploadBtn">Nạp .SRT/.VTT/.ASS</button>
        </div>
        <input type="file" id="fileIn" accept=".srt,.vtt,.ass,.ssa,.json,.txt" style="display:none">
      </div>
      <div class="sec">
        <div class="lbl"><span>Chế độ phụ đề</span><span id="offVal">Lệch: 0.0s</span></div>
        <div class="row">
          <select id="subMode" style="flex:1.4">
            <option value="bilingual">Song ngữ</option>
            <option value="translated">Chỉ bản dịch</option>
            <option value="original">Chỉ gốc</option>
            <option value="off">Ẩn phụ đề</option>
          </select>
          <button type="button" class="btn-sm" id="offMinus" style="flex:0.5">-0.5s</button>
          <button type="button" class="btn-sm" id="offPlus" style="flex:0.5">+0.5s</button>
        </div>
      </div>
      <div class="sec">
        <div class="lbl"><span>Ngôn ngữ đích & Giọng đọc Edge AI</span></div>
        <div class="row">
          <select id="langSel" style="flex:0.9"></select>
          <select id="voiceSel" style="flex:1.4"></select>
        </div>
      </div>
      <div class="sec">
        <div class="lbl"><span>Âm lượng video gốc (Auto-Duck)</span><span id="volVal">15%</span></div>
        <input type="range" id="volRng" min="0" max="100" step="5">
      </div>
      <div class="sec">
        <div class="lbl"><span>Tốc độ đọc ưu tiên</span><span id="spdVal">1.2x</span></div>
        <input type="range" id="spdRng" min="0.8" max="1.8" step="0.1">
      </div>
      <div class="sec">
        <div class="lbl"><span>Cỡ chữ phụ đề</span><span id="fntVal">100%</span></div>
        <input type="range" id="fntRng" min="0.7" max="1.6" step="0.1">
      </div>
      <div class="sec">
        <label class="chk-row"><span>Đồng bộ tốc độ kép (Video + TTS)</span><input type="checkbox" id="chkDual"></label>
        <label class="chk-row"><span>Khử thoại gốc L-R (giữ nhạc nền)</span><input type="checkbox" id="chkVocal"></label>
        <label class="chk-row"><span>Tự tiếp tục khi chuyển video</span><input type="checkbox" id="chkAutoCont"></label>
      </div>
      <div class="pron-box">
        <div class="lbl"><span>Từ điển sửa phát âm cục bộ</span></div>
        <div class="row">
          <input type="text" id="pFrom" placeholder="Từ gốc (vd: API)">
          <input type="text" id="pTo" placeholder="Đọc thành (vd: Ây Pi Ai)">
          <button type="button" class="btn-sm" id="pAdd" style="flex:0.45">+</button>
        </div>
        <div class="pron-list" id="pList"></div>
      </div>
      <div class="row" style="margin-top:10px">
        <button type="button" class="btn-sm danger" id="disableSite">Tắt trên trang này</button>
      </div>
    `;
    shadowRoot.appendChild(drawer);
    ui.drawer = drawer;
    ui.statusLabel = drawer.querySelector('#st');
    ui.dubBtn = drawer.querySelector('#dub');
    ui.drawerPipBtn = drawer.querySelector('#drawerPipBtn');
    ui.trackSel = drawer.querySelector('#trk');
    ui.pronList = drawer.querySelector('#pList');
    drawer.querySelector('#hostTag').textContent = HOST;

    // Populate langs & voices
    const langSel = drawer.querySelector('#langSel');
    LANGS.forEach((l) => {
      const o = document.createElement('option');
      o.value = l.code; o.textContent = l.label;
      if (l.code === cfg.targetLang) o.selected = true;
      langSel.appendChild(o);
    });
    const voiceSel = drawer.querySelector('#voiceSel');
    if (cfg.voiceName && !VOICES.some((v) => v.voice === cfg.voiceName)) {
      const o = document.createElement('option');
      o.value = cfg.voiceName; o.textContent = cfg.voiceName; o.selected = true;
      voiceSel.appendChild(o);
    }
    VOICES.forEach((v) => {
      const o = document.createElement('option');
      o.value = v.voice; o.textContent = v.label;
      if (v.voice === cfg.voiceName) o.selected = true;
      voiceSel.appendChild(o);
    });

    const subModeSel = drawer.querySelector('#subMode');
    subModeSel.value = cfg.subtitleMode;
    const volRng = drawer.querySelector('#volRng');
    const volVal = drawer.querySelector('#volVal');
    volRng.value = String(cfg.videoVolume);
    volVal.textContent = cfg.videoVolume + '%';
    const spdRng = drawer.querySelector('#spdRng');
    const spdVal = drawer.querySelector('#spdVal');
    spdRng.value = String(cfg.speechSpeed);
    spdVal.textContent = cfg.speechSpeed + 'x';
    const fntRng = drawer.querySelector('#fntRng');
    const fntVal = drawer.querySelector('#fntVal');
    fntRng.value = String(cfg.fontScale);
    fntVal.textContent = Math.round(cfg.fontScale * 100) + '%';
    const offVal = drawer.querySelector('#offVal');

    const chkDual = drawer.querySelector('#chkDual');
    const chkVocal = drawer.querySelector('#chkVocal');
    const chkAutoCont = drawer.querySelector('#chkAutoCont');
    chkDual.checked = !!cfg.dualSpeedSync;
    chkVocal.checked = !!cfg.vocalRemoval;
    chkAutoCont.checked = !!cfg.autoContinueDubbing;

    // Bind events
    drawer.querySelector('#cls').addEventListener('click', () => { drawerOpen = false; drawer.classList.remove('open'); });
    ui.drawerPipBtn.addEventListener('click', () => { togglePictureInPicture(); });

    ui.dubBtn.addEventListener('click', () => {
      unlockAudio();
      dubActive = !dubActive;
      if (dubActive) {
        if (!cues.length && tracks.length) selectTrack(tracks[0].id, false);
        setStatus('playing', cues.length ? 'Đang lồng tiếng' : 'Đang chờ phụ đề...');
        if (activeVideo && !activeVideo.paused) onVideoTimeUpdate();
      } else {
        stopSpeaking(true);
        setStatus('idle', 'Đã tạm dừng lồng tiếng');
      }
    });

    ui.trackSel.addEventListener('change', () => {
      if (ui.trackSel.value) selectTrack(ui.trackSel.value, false);
    });

    const fileIn = drawer.querySelector('#fileIn');
    drawer.querySelector('#uploadBtn').addEventListener('click', () => fileIn.click());
    fileIn.addEventListener('change', () => {
      const f = fileIn.files && fileIn.files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        const rawText = String(reader.result || '');
        // Binary file guard
        if (/[\x00-\x08\x0e-\x1f]{2}/.test(rawText.slice(0, 2048))) {
          setStatus('error', 'Tệp nhị phân không hợp lệ (hãy chọn .srt/.vtt/.ass)');
          return;
        }
        const ext = (f.name.split('.').pop() || '').toLowerCase();
        const parsed = parseAnySubtitle(rawText, ext);
        if (!parsed.length) {
          setStatus('error', 'Không đọc được tệp phụ đề');
          return;
        }
        const id = 'local_' + Date.now();
        registerTrack({ id, label: 'Tệp: ' + f.name + ' (' + parsed.length + ')', lang: 'auto', format: ext, cues: parsed });
        selectTrack(id, false);
      };
      reader.readAsText(f, 'utf-8');
      fileIn.value = '';
    });

    drawer.querySelector('#rescanBtn').addEventListener('click', () => {
      const v = findPrimaryVideo();
      if (v && v !== activeVideo) attachVideo(v);
      else if (activeVideo) scanVideoTracks(activeVideo);
      window.dispatchEvent(new CustomEvent(EVENT_PROBE));
      setStatus(dubActive ? 'playing' : 'idle', 'Đã quét (' + tracks.length + ' track)');
    });

    subModeSel.addEventListener('change', () => {
      cfg.subtitleMode = subModeSel.value;
      chrome.storage.local.set({ uniSubtitleMode: cfg.subtitleMode });
      if (activeVideo) updateOverlayAtTime(Number(activeVideo.currentTime) || 0);
    });

    const updateOffset = (delta) => {
      cfg.offsetSec = Math.max(-10, Math.min(10, Number((cfg.offsetSec + delta).toFixed(1))));
      offVal.textContent = 'Lệch: ' + (cfg.offsetSec >= 0 ? '+' : '') + cfg.offsetSec.toFixed(1) + 's';
      if (activeVideo) updateOverlayAtTime(Number(activeVideo.currentTime) || 0);
    };
    drawer.querySelector('#offMinus').addEventListener('click', () => updateOffset(-0.5));
    drawer.querySelector('#offPlus').addEventListener('click', () => updateOffset(0.5));

    langSel.addEventListener('change', () => {
      cfg.targetLang = langSel.value;
      chrome.storage.local.set({ targetLang: cfg.targetLang });
      translatingRanges.clear();
      cues.forEach((c) => { c.trans = ''; });
      clearAudioCache();
      if (activeVideo) ensureTranslatedWindow(Math.max(0, findCueIndex(Number(activeVideo.currentTime) || 0)));
    });

    voiceSel.addEventListener('change', () => {
      cfg.voiceName = voiceSel.value;
      chrome.storage.local.set({ voiceName: cfg.voiceName });
      clearAudioCache();
    });

    volRng.addEventListener('input', () => {
      cfg.videoVolume = Number(volRng.value);
      volVal.textContent = cfg.videoVolume + '%';
      chrome.storage.local.set({ videoVolume: cfg.videoVolume });
      if (isDucked) applyDuck(true);
    });

    spdRng.addEventListener('input', () => {
      cfg.speechSpeed = Number(spdRng.value);
      spdVal.textContent = cfg.speechSpeed + 'x';
      chrome.storage.local.set({ speechSpeed: cfg.speechSpeed });
    });

    fntRng.addEventListener('input', () => {
      cfg.fontScale = Number(fntRng.value);
      fntVal.textContent = Math.round(cfg.fontScale * 100) + '%';
      chrome.storage.local.set({ uniFontScale: cfg.fontScale });
      updateDynamicFontSize();
    });

    chkDual.addEventListener('change', () => {
      cfg.dualSpeedSync = chkDual.checked;
      chrome.storage.local.set({ uniDualSpeedSync: cfg.dualSpeedSync });
      if (!cfg.dualSpeedSync) restoreVideoRate();
    });

    chkVocal.addEventListener('change', () => {
      cfg.vocalRemoval = chkVocal.checked;
      chrome.storage.local.set({ uniVocalRemoval: cfg.vocalRemoval });
      if (!cfg.vocalRemoval && activeVideo && webAudioMap.has(activeVideo)) {
        setVocalRemovalActive(activeVideo, false);
      }
    });

    chkAutoCont.addEventListener('change', () => {
      cfg.autoContinueDubbing = chkAutoCont.checked;
      chrome.storage.local.set({ uniAutoContinue: cfg.autoContinueDubbing });
    });

    drawer.querySelector('#pAdd').addEventListener('click', () => {
      const f = drawer.querySelector('#pFrom');
      const t = drawer.querySelector('#pTo');
      const matchText = (f.value || '').trim();
      const replacementText = (t.value || '').trim();
      if (!matchText || !replacementText) return;
      const next = (cfg.pronRules || []).concat([{ matchText, targetText: matchText, targetOccurrence: 1, replacementText, enabled: true }]);
      cfg.pronRules = next;
      chrome.storage.local.set({ ytmPronunciationRules: next });
      f.value = ''; t.value = '';
      clearAudioCache();
      renderPronList();
    });

    drawer.querySelector('#disableSite').addEventListener('click', () => {
      const next = Array.from(new Set((cfg.disabledDomains || []).concat([HOST])));
      cfg.disabledDomains = next;
      chrome.storage.local.set({ disabledDomains: next });
      teardownUI();
    });

    container.appendChild(shadowHost);
    renderTrackSelect();
    renderPronList();
    setStatus(statusKind, statusText);
    updateDynamicFontSize();
    updatePipUiState();
  }

  function teardownUI() {
    detachVideo();
    if (shadowHost && shadowHost.parentNode) shadowHost.parentNode.removeChild(shadowHost);
    shadowHost = null;
    shadowRoot = null;
    ui = {};
  }

  // ============================================================================
  // Boot, Storage Sync, Popup Commands & Event Listeners
  // ============================================================================
  function loadSettings(cb) {
    chrome.storage.local.get({
      uniEnabled: true,
      disabledDomains: [],
      targetLang: 'vi',
      voiceName: 'vi-VN-NamMinhNeural',
      videoVolume: 15,
      speechSpeed: 1.2,
      uniSubtitleMode: 'bilingual',
      uniFontScale: 1.0,
      uniBottomPct: 10,
      uniDualSpeedSync: true,
      uniVocalRemoval: false,
      uniAutoContinue: true,
      ytmPronunciationRules: []
    }, (items) => {
      if (items) {
        cfg.uniEnabled = items.uniEnabled !== false;
        cfg.disabledDomains = Array.isArray(items.disabledDomains) ? items.disabledDomains : [];
        cfg.targetLang = items.targetLang || 'vi';
        cfg.voiceName = items.voiceName || 'vi-VN-NamMinhNeural';
        cfg.videoVolume = Number.isFinite(Number(items.videoVolume)) ? Number(items.videoVolume) : 15;
        cfg.speechSpeed = Number.isFinite(Number(items.speechSpeed)) ? Number(items.speechSpeed) : 1.2;
        cfg.subtitleMode = items.uniSubtitleMode || 'bilingual';
        cfg.fontScale = Number(items.uniFontScale) || 1.0;
        cfg.bottomPct = Number(items.uniBottomPct) || 10;
        cfg.dualSpeedSync = items.uniDualSpeedSync !== false;
        cfg.vocalRemoval = items.uniVocalRemoval === true;
        cfg.autoContinueDubbing = items.uniAutoContinue !== false;
        cfg.pronRules = Array.isArray(items.ytmPronunciationRules) ? items.ytmPronunciationRules : [];
      }
      if (cb) cb();
    });
  }

  // Listen to popup manual trigger commands
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.type === 'YTM_UNI_FORCE_SHOW') {
      forceUiShown = true;
      cfg.uniEnabled = true;
      cfg.disabledDomains = (cfg.disabledDomains || []).filter((d) => d !== HOST);
      const v = findPrimaryVideo();
      if (v) attachVideo(v);
      else if (window.self === window.top) ensureShadowUI();
      window.dispatchEvent(new CustomEvent(EVENT_PROBE));
      sendResponse({ ok: true, hasVideo: !!v });
      return false;
    }
    if (msg.type === 'YTM_UNI_TOGGLE_PIP') {
      const v = activeVideo || findPrimaryVideo();
      if (!v) return false;
      if (v !== activeVideo) attachVideo(v);
      togglePictureInPicture().then((ok) => sendResponse({ ok }));
      return true;
    }
    return false;
  });

  window.addEventListener(EVENT_CAP, (e) => {
    if (isDomainDisabled()) return;
    handleCapturedPayload(e.detail);
  });

  const firstTouchUnlock = () => unlockAudio();
  window.addEventListener('pointerdown', firstTouchUnlock, { once: true, passive: true });
  window.addEventListener('touchend', firstTouchUnlock, { once: true, passive: true });

  ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange'].forEach((ev) => {
    document.addEventListener(ev, remountHost);
  });

  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    if (ch.uniEnabled) cfg.uniEnabled = ch.uniEnabled.newValue !== false;
    if (ch.disabledDomains) cfg.disabledDomains = Array.isArray(ch.disabledDomains.newValue) ? ch.disabledDomains.newValue : [];
    if (ch.targetLang && ch.targetLang.newValue) {
      cfg.targetLang = ch.targetLang.newValue;
      translatingRanges.clear();
      cues.forEach((c) => { c.trans = ''; });
      clearAudioCache();
    }
    if (ch.voiceName && ch.voiceName.newValue) { cfg.voiceName = ch.voiceName.newValue; clearAudioCache(); }
    if (ch.videoVolume && ch.videoVolume.newValue !== undefined) cfg.videoVolume = Number(ch.videoVolume.newValue);
    if (ch.speechSpeed && ch.speechSpeed.newValue !== undefined) cfg.speechSpeed = Number(ch.speechSpeed.newValue);
    if (ch.uniDualSpeedSync) cfg.dualSpeedSync = ch.uniDualSpeedSync.newValue !== false;
    if (ch.uniVocalRemoval) cfg.vocalRemoval = ch.uniVocalRemoval.newValue === true;
    if (ch.uniAutoContinue) cfg.autoContinueDubbing = ch.uniAutoContinue.newValue !== false;
    if (ch.ytmPronunciationRules) {
      cfg.pronRules = Array.isArray(ch.ytmPronunciationRules.newValue) ? ch.ytmPronunciationRules.newValue : [];
      clearAudioCache();
      renderPronList();
    }
    if (isDomainDisabled()) {
      teardownUI();
    } else {
      const v = findPrimaryVideo();
      if (v) attachVideo(v);
    }
  });

  // SPA navigation & lazy video watcher (checks every 1.2s)
  let lastHref = location.href;
  setInterval(() => {
    if (isDomainDisabled()) return;
    if (location.href !== lastHref) {
      lastHref = location.href;
      resetForNewPage();
    }
    const v = findPrimaryVideo();
    if (v && v !== activeVideo) attachVideo(v);
    else if (activeVideo && !activeVideo.isConnected) detachVideo();
    else if (activeVideo && !tracks.length) scanVideoTracks(activeVideo);
  }, 1200);

  loadSettings(() => {
    if (isDomainDisabled()) return;
    injectHookFallback();
    window.dispatchEvent(new CustomEvent(EVENT_READY));
    const initScan = () => {
      if (isDomainDisabled()) return;
      const v = findPrimaryVideo();
      if (v) attachVideo(v);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initScan, { once: true });
    } else {
      initScan();
    }
  });
})();
