/* YouTranslate Mobile v31 - Universal Background Engine (6-Tier 100% Client-Side Free APIs) */
(function () {
  'use strict';

  const TRANS_CACHE = new Map();
  const MAX_CACHE = 800;
  let gBatchToken = null;
  const G_BATCH_TTL = 3600000;
  let msEdgeAuthCache = { token: '', exp: 0 };

  function cacheGet(key) {
    if (!TRANS_CACHE.has(key)) return null;
    const val = TRANS_CACHE.get(key);
    TRANS_CACHE.delete(key);
    TRANS_CACHE.set(key, val);
    return val;
  }

  function cacheSet(key, val) {
    if (TRANS_CACHE.has(key)) TRANS_CACHE.delete(key);
    TRANS_CACHE.set(key, val);
    if (TRANS_CACHE.size > MAX_CACHE) {
      TRANS_CACHE.delete(TRANS_CACHE.keys().next().value);
    }
  }

  function normLang(code) {
    if (!code) return '';
    return String(code).trim().replace(/_/g, '-').toLowerCase();
  }

  function baseLang(code) {
    const n = normLang(code);
    if (!n || n === 'auto') return '';
    if (n.startsWith('zh-tw') || n.startsWith('zh-hk') || n.startsWith('zh-hant')) return 'zh-hant';
    if (n.startsWith('zh')) return 'zh-hans';
    return n.split('-')[0];
  }

  function toGoogleLang(code) {
    const n = normLang(code);
    if (!n || n === 'auto') return 'auto';
    if (n === 'zh-tw' || n === 'zh-hk' || n === 'zh-hant') return 'zh-TW';
    if (n.startsWith('zh')) return 'zh-CN';
    return n.split('-')[0];
  }

  function toMsLang(code) {
    const n = normLang(code);
    if (!n || n === 'auto') return '';
    if (n === 'zh-tw' || n === 'zh-hk' || n === 'zh-hant') return 'zh-Hant';
    if (n.startsWith('zh')) return 'zh-Hans';
    return n.split('-')[0];
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => { if (ctrl) ctrl.abort(); }, timeoutMs || 15000);
    try {
      const opts = Object.assign({}, options || {});
      if (ctrl) opts.signal = ctrl.signal;
      return await fetch(url, opts);
    } finally {
      clearTimeout(timer);
    }
  }

  // Tier 1: Microsoft Edge Translator (JWT from edge.microsoft.com/translate/auth, zero HMAC, up to 50k chars)
  async function getMsEdgeJwt(forceRefresh) {
    const now = Date.now();
    if (!forceRefresh && msEdgeAuthCache.token && msEdgeAuthCache.exp > now) {
      return msEdgeAuthCache.token;
    }
    const res = await fetchWithTimeout('https://edge.microsoft.com/translate/auth', { method: 'GET', cache: 'no-store' }, 10000);
    if (!res.ok) throw new Error('ms_edge_auth_' + res.status);
    const jwt = (await res.text()).trim();
    if (!jwt || jwt.length < 20) throw new Error('ms_edge_auth_empty');
    // Cache 30s safe window (matching Edge client behavior)
    msEdgeAuthCache = { token: jwt, exp: now + 30000 };
    return jwt;
  }

  async function translateMsEdgeFree(texts, sourceLang, targetLang) {
    const to = toMsLang(targetLang);
    if (!to) throw new Error('ms_edge_no_target');
    const from = toMsLang(sourceLang);
    let url = 'https://api-edge.cognitive.microsofttranslator.com/translate?api-version=3.0&to=' + encodeURIComponent(to);
    if (from) url += '&from=' + encodeURIComponent(from);

    let jwt = await getMsEdgeJwt(false);
    let res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + jwt,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(texts.map((t) => ({ Text: t })))
    }, 15000);

    if (res.status === 401 || res.status === 403) {
      jwt = await getMsEdgeJwt(true);
      res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + jwt,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(texts.map((t) => ({ Text: t })))
      }, 15000);
    }
    if (!res.ok) throw new Error('ms_edge_trans_' + res.status);
    const json = await res.json();
    if (!Array.isArray(json) || json.length !== texts.length) throw new Error('ms_edge_invalid');
    return json.map((row, idx) => {
      const tr = row && Array.isArray(row.translations) && row.translations[0];
      return (tr && typeof tr.text === 'string') ? tr.text : texts[idx];
    });
  }

  // Tier 2: Google Translate GTX POST batch
  async function translateGoogleGtxPost(texts, sourceLang, targetLang) {
    const tl = toGoogleLang(targetLang);
    const sl = toGoogleLang(sourceLang) || 'auto';
    const url = new URL('https://translate.googleapis.com/translate_a/t');
    url.searchParams.set('client', 'gtx');
    url.searchParams.set('sl', sl);
    url.searchParams.set('tl', tl);
    const body = new URLSearchParams();
    for (let i = 0; i < texts.length; i++) body.append('q', texts[i]);
    const res = await fetchWithTimeout(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body
    }, 15000);
    if (!res.ok) throw new Error('gtx_post_' + res.status);
    const json = await res.json();
    if (!Array.isArray(json)) throw new Error('gtx_post_invalid');
    const out = json.map((item) => {
      if (typeof item === 'string') return item;
      if (Array.isArray(item) && typeof item[0] === 'string') return item[0];
      return '';
    });
    if (out.length !== texts.length) throw new Error('gtx_post_len_mismatch');
    return out;
  }

  // Tier 3: Google Translate dict-chrome-ex (tokenless lightweight fallback)
  async function translateGoogleDictChromeEx(texts, sourceLang, targetLang) {
    const tl = toGoogleLang(targetLang);
    const sl = toGoogleLang(sourceLang) || 'auto';
    const url = new URL('https://translate.googleapis.com/translate_a/t');
    url.searchParams.set('client', 'dict-chrome-ex');
    url.searchParams.set('sl', sl);
    url.searchParams.set('tl', tl);
    const body = new URLSearchParams();
    for (let i = 0; i < texts.length; i++) body.append('q', texts[i]);
    const res = await fetchWithTimeout(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body
    }, 15000);
    if (!res.ok) throw new Error('dict_ex_' + res.status);
    const json = await res.json();
    if (!Array.isArray(json)) throw new Error('dict_ex_invalid');
    const out = json.map((item) => {
      if (typeof item === 'string') return item;
      if (Array.isArray(item) && typeof item[0] === 'string') return item[0];
      return '';
    });
    if (out.length !== texts.length) throw new Error('dict_ex_len_mismatch');
    return out;
  }

  // Tier 4: Microsoft Translator Anonymous Batch (reuses Edge token from background.js)
  async function translateMicrosoftBatch(texts, sourceLang, targetLang) {
    const edge = globalThis.__ytmEdge;
    if (!edge || typeof edge.getToken !== 'function') throw new Error('ms_token_unavailable');
    const tok = await edge.getToken();
    const to = toMsLang(targetLang);
    const from = toMsLang(sourceLang);
    let url = 'https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=' + encodeURIComponent(to);
    if (from) url += '&from=' + encodeURIComponent(from);
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + tok.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(texts.map((t) => ({ Text: t })))
    }, 15000);
    if (!res.ok) throw new Error('ms_trans_' + res.status);
    const json = await res.json();
    if (!Array.isArray(json) || json.length !== texts.length) throw new Error('ms_trans_invalid');
    return json.map((row, idx) => {
      const tr = row && Array.isArray(row.translations) && row.translations[0];
      return (tr && typeof tr.text === 'string') ? tr.text : texts[idx];
    });
  }

  // Tier 5: Google Translate batchexecute RPC (MkEWBc)
  async function getGoogleBatchToken() {
    if (gBatchToken && gBatchToken.time + G_BATCH_TTL > Date.now()) return gBatchToken;
    const res = await fetchWithTimeout('https://translate.google.com', { method: 'GET' }, 10000);
    if (!res.ok) throw new Error('gbatch_tok_' + res.status);
    const html = await res.text();
    const mSid = html.match(/"FdrFJe":"(.*?)"/);
    const mBl = html.match(/"cfb2h":"(.*?)"/);
    if (!mSid || !mBl) throw new Error('gbatch_tok_parse');
    const mAt = html.match(/"SNlM0e":"(.*?)"/);
    gBatchToken = { sid: mSid[1], bl: mBl[1], at: mAt ? mAt[1] : '', time: Date.now() };
    return gBatchToken;
  }

  async function translateGoogleBatchRpc(texts, sourceLang, targetLang) {
    const tok = await getGoogleBatchToken();
    const sep = '\n§§§\n';
    const joined = texts.join(sep);
    const sl = toGoogleLang(sourceLang) || 'auto';
    const tl = toGoogleLang(targetLang);
    const freq = JSON.stringify([[['MkEWBc', JSON.stringify([[joined, sl, tl, true], [null]]), null, 'generic']]]);
    const body = new URLSearchParams({
      rpcids: 'MkEWBc',
      'source-path': '/',
      'f.sid': tok.sid,
      bl: tok.bl,
      hl: 'en',
      'soc-app': '1',
      'soc-platform': '1',
      'soc-device': '1',
      _reqid: String(Math.floor(10000 + 10000 * Math.random())),
      rt: 'c',
      'f.req': freq,
      at: tok.at
    });
    const res = await fetchWithTimeout('https://translate.google.com/_/TranslateWebserverUi/data/batchexecute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body,
      cache: 'no-cache',
      redirect: 'manual'
    }, 15000);
    if (!res.ok) throw new Error('gbatch_rpc_' + res.status);
    const raw = await res.text();
    const arrMatch = /\[.*\]/.exec(raw);
    if (!arrMatch) throw new Error('gbatch_rpc_parse');
    const outer = JSON.parse(arrMatch[0]);
    const inner = JSON.parse(outer[0][2]);
    const fullText = inner[1][0][0][5].map((x) => (x && x[0]) || '').filter(Boolean).join(' ');
    const parts = fullText.split(/\s*§§§\s*/);
    if (parts.length !== texts.length) throw new Error('gbatch_rpc_split_mismatch');
    return parts.map((p) => p.trim());
  }

  // Tier 6: Google GTX GET single fallback
  async function translateGoogleGtxSingle(text, sourceLang, targetLang) {
    const sl = toGoogleLang(sourceLang) || 'auto';
    const tl = toGoogleLang(targetLang);
    const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=' +
      encodeURIComponent(sl) + '&tl=' + encodeURIComponent(tl) + '&dt=t&q=' + encodeURIComponent(text);
    const res = await fetchWithTimeout(url, { method: 'GET' }, 12000);
    if (!res.ok) throw new Error('gtx_single_' + res.status);
    const data = await res.json();
    if (!Array.isArray(data) || !Array.isArray(data[0])) return text;
    return data[0].map((seg) => (seg && seg[0]) || '').join('').trim() || text;
  }

  async function translateBatch(texts, sourceLang, targetLang) {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    const tlBase = baseLang(targetLang) || 'vi';
    const slBase = baseLang(sourceLang);
    if (slBase && slBase === tlBase) {
      return texts.slice();
    }

    const result = new Array(texts.length);
    const missingIdx = [];
    const missingTexts = [];

    for (let i = 0; i < texts.length; i++) {
      const t = String(texts[i] || '').trim();
      if (!t) {
        result[i] = '';
        continue;
      }
      const key = tlBase + '|' + t;
      const hit = cacheGet(key);
      if (hit !== null) {
        result[i] = hit;
      } else {
        missingIdx.push(i);
        missingTexts.push(t);
      }
    }

    if (missingTexts.length === 0) return result;

    let pos = 0;
    while (pos < missingTexts.length) {
      const chunkTexts = [];
      const chunkIndices = [];
      let chars = 0;
      while (pos < missingTexts.length && chunkTexts.length < 25 && (chars + missingTexts[pos].length < 3000 || chunkTexts.length === 0)) {
        chunkTexts.push(missingTexts[pos]);
        chunkIndices.push(missingIdx[pos]);
        chars += missingTexts[pos].length;
        pos++;
      }

      let translated = null;
      const tiers = [
        () => translateGoogleGtxPost(chunkTexts, sourceLang, targetLang),
        () => translateMsEdgeFree(chunkTexts, sourceLang, targetLang),
        () => translateGoogleDictChromeEx(chunkTexts, sourceLang, targetLang),
        () => translateMicrosoftBatch(chunkTexts, sourceLang, targetLang),
        () => translateGoogleBatchRpc(chunkTexts, sourceLang, targetLang)
      ];

      for (let t = 0; t < tiers.length; t++) {
        try {
          translated = await tiers[t]();
          if (Array.isArray(translated) && translated.length === chunkTexts.length) break;
          translated = null;
        } catch (err) {
          translated = null;
        }
      }

      if (!translated) {
        translated = [];
        for (let k = 0; k < chunkTexts.length; k++) {
          try {
            translated.push(await translateGoogleGtxSingle(chunkTexts[k], sourceLang, targetLang));
          } catch (e) {
            translated.push(chunkTexts[k]);
          }
        }
      }

      for (let k = 0; k < chunkIndices.length; k++) {
        const outStr = String(translated[k] || chunkTexts[k]).trim();
        result[chunkIndices[k]] = outStr;
        cacheSet(tlBase + '|' + chunkTexts[k], outStr);
      }
    }

    return result;
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;

    if (msg.action === 'YTM_UNI_TRANSLATE') {
      translateBatch(msg.texts || [], msg.sourceLang || 'auto', msg.targetLang || 'vi')
        .then((translations) => sendResponse({ success: true, translations }))
        .catch((err) => sendResponse({ success: false, error: String(err && err.message || err) }));
      return true;
    }

    if (msg.action === 'YTM_UNI_FETCH') {
      (async () => {
        try {
          const url = String(msg.url || '');
          if (!/^https?:\/\//i.test(url)) {
            sendResponse({ success: false, error: 'invalid_url' });
            return;
          }
          const res = await fetchWithTimeout(url, {
            method: msg.method || 'GET',
            headers: msg.headers || {},
            credentials: msg.credentials || 'omit'
          }, msg.timeoutMs || 15000);
          const text = await res.text();
          sendResponse({
            success: res.ok,
            status: res.status,
            contentType: res.headers.get('content-type') || '',
            text
          });
        } catch (err) {
          sendResponse({ success: false, error: String(err && err.message || err) });
        }
      })();
      return true;
    }

    if (msg.action === 'YTM_UNI_TTS') {
      (async () => {
        try {
          const edge = globalThis.__ytmEdge;
          if (!edge || typeof edge.synthesize !== 'function') {
            sendResponse({ success: false, error: 'edge_tts_unavailable' });
            return;
          }
          const blob = await edge.synthesize(String(msg.text || ''), msg.voiceName || 'vi-VN-NamMinhNeural');
          const b64 = edge.arrayBufferToBase64(await blob.arrayBuffer());
          sendResponse({ success: true, audioData: b64, mimeType: blob.type || 'audio/mpeg' });
        } catch (err) {
          sendResponse({ success: false, error: String(err && err.message || err) });
        }
      })();
      return true;
    }

    return false;
  });
})();
