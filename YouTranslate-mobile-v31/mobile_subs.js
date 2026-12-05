/* YouTranslate mobile subs (v14): lấy phụ đề trực tiếp trên m.youtube.com, chạy trong thế giới cô lập.
   - Đồng bộ ngay targetLang từ chrome.storage.local lên data-ytm-target-lang khi mở trang để
     bộ bắt XHR/fetch trong MAIN world luôn biết ngôn ngữ đích cần chuyển Auto CC.
   - Kiểm tra xem video có bản âm thanh Tiếng Việt hay không (data-ytm-vi-audio="1" hoặc "0").
   - Phối hợp chặt chẽ với mobile_audio.js (MAIN world) để lấy phụ đề Auto-translate (tlang + fmt=json3)
     kể cả khi video yêu cầu token pot hoặc đang để phụ đề English / Vietnamese. */
(function () {
  'use strict';
  if (location.hostname !== 'm.youtube.com') return;

  var TAG = '[YTM-SUB]';
  var CAPS_ATTR = 'data-ytm-caps';
  var STICKY_KEY = 'yt-player-caption-sticky-language';
  var STICKY_CAP_KEY = 'yt-player-sticky-caption';
  var DAY_MS = 24 * 60 * 60 * 1000;

  var state = { key: '', status: 'idle', payload: null, token: 0 };
  var prByVid = {};
  var prTriedAt = {};
  var scannedVid = {};
  var lastPotByVid = {};

  function log() {
    try {
      var a = [].slice.call(arguments);
      console.log.apply(console, [TAG].concat(a));
      if (typeof window.__ytmLog === 'function') window.__ytmLog('sub: ' + a.join(' '));
    } catch (e) {}
  }

  // Luôn bật sẵn cờ phụ đề tự động của trình phát YouTube và đồng bộ ngôn ngữ đích
  function syncTargetLangAndStickyCap() {
    try {
      var now = Date.now();
      localStorage.setItem(STICKY_CAP_KEY, JSON.stringify({
        data: true,
        creation: now,
        expiration: now + 30 * DAY_MS
      }));
      localStorage.removeItem(STICKY_KEY);
    } catch (e) {}
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get({ targetLang: 'vi' }, function (items) {
          var tl = (items && items.targetLang) || 'vi';
          if (document.documentElement) {
            document.documentElement.setAttribute('data-ytm-target-lang', tl);
          }
        });
        if (chrome.storage.onChanged) {
          chrome.storage.onChanged.addListener(function (changes, area) {
            if (area === 'local' && changes.targetLang && changes.targetLang.newValue) {
              if (document.documentElement) {
                document.documentElement.setAttribute('data-ytm-target-lang', changes.targetLang.newValue);
              }
            }
          });
        }
      } else if (document.documentElement) {
        document.documentElement.setAttribute('data-ytm-target-lang', 'vi');
      }
    } catch (e) {}
  }
  syncTargetLangAndStickyCap();

  function currentVid() {
    try { return new URLSearchParams(location.search).get('v') || ''; } catch (e) { return ''; }
  }

  function fetchText(url, ms) {
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, ms);
    return fetch(url, ctrl ? { signal: ctrl.signal, credentials: 'include' } : { credentials: 'include' }).then(function (res) {
      return res.text().then(function (text) { return { ok: res.ok, status: res.status, text: text }; });
    }).finally(function () { clearTimeout(timer); });
  }

  function extractAssignedJson(text, name) {
    var m = new RegExp(name + '\\s*=\\s*\\{').exec(text);
    if (!m) return null;
    var start = m.index + m[0].length - 1;
    var depth = 0, inStr = false, esc = false;
    for (var i = start; i < text.length; i++) {
      var c = text.charAt(i);
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(text.slice(start, i + 1)); } catch (e) { return null; }
        }
      }
    }
    return null;
  }

  function playerResponseFromDom(vid) {
    if (prByVid[vid]) return prByVid[vid];
    if (scannedVid[vid]) return null;
    scannedVid[vid] = true;
    var scripts = document.getElementsByTagName('script');
    for (var i = 0; i < scripts.length; i++) {
      var txt = scripts[i].textContent || '';
      if (txt.indexOf('ytInitialPlayerResponse') < 0) continue;
      var pr = extractAssignedJson(txt, 'ytInitialPlayerResponse');
      if (pr && pr.videoDetails && pr.videoDetails.videoId === vid) {
        prByVid[vid] = pr;
        return pr;
      }
    }
    return null;
  }

  function loadPlayerResponseFromWatch(vid) {
    return fetchText('/watch?v=' + encodeURIComponent(vid), 6000).then(function (r) {
      var pr = extractAssignedJson(r.text, 'ytInitialPlayerResponse');
      if (pr && pr.videoDetails && pr.videoDetails.videoId === vid) prByVid[vid] = pr;
      return pr;
    });
  }

  function captionTracksOf(pr) {
    var list = pr && pr.captions && pr.captions.playerCaptionsTracklistRenderer;
    return list && Array.isArray(list.captionTracks) ? list.captionTracks : [];
  }

  function setCaps(value) {
    var root = document.documentElement;
    if (!root) return;
    if (value === null) { root.removeAttribute(CAPS_ATTR); return; }
    if (root.getAttribute(CAPS_ATTR) !== value) {
      root.setAttribute(CAPS_ATTR, value);
      log('video này', value === '1' ? 'có phụ đề' : 'không có phụ đề');
    }
  }

  function isVietnameseTrackObj(t) {
    if (!t) return false;
    var id = String(t.id || t.audioTrackId || t.languageCode || '').toLowerCase();
    var name = String(t.displayName || t.name || t.label || '').toLowerCase();
    if (/^vi([-_.]|$)/.test(id) || /(^|[^a-z])vi([-_.0-9]|$)/.test(id)) return true;
    if (name.indexOf('tiếng việt') >= 0 || name.indexOf('vietnamese') >= 0) return true;
    return false;
  }

  function audioInfoOf(pr) {
    var f = pr && pr.streamingData && pr.streamingData.adaptiveFormats;
    if (!Array.isArray(f)) return { multi: false, hasVi: false, origId: '' };
    var ids = {}, n = 0, origId = '', hasVi = false;
    for (var i = 0; i < f.length; i++) {
      var t = f[i] && f[i].audioTrack;
      if (t && t.id) {
        if (!ids[t.id]) { ids[t.id] = true; n++; }
        if (t.audioIsDefault && !origId) origId = t.id;
        if (isVietnameseTrackObj(t)) hasVi = true;
      }
    }
    return { multi: n > 1, hasVi: hasVi, origId: origId };
  }

  function tick() {
    try {
      var vid = currentVid();
      if (!vid) { setCaps(null); return; }
      var pr = playerResponseFromDom(vid) || prByVid[vid] || null;
      if (!pr) {
        if (Date.now() - (prTriedAt[vid] || 0) > 10000) {
          prTriedAt[vid] = Date.now();
          loadPlayerResponseFromWatch(vid).catch(function (e) { log('không tải được /watch:', String(e)); });
        }
        setCaps(null);
        return;
      }
      setCaps(captionTracksOf(pr).length > 0 ? '1' : '0');
      var root = document.documentElement;
      if (root) {
        var info = audioInfoOf(pr);
        root.setAttribute('data-ytm-multiaudio', info.multi ? '1' : '0');
        root.setAttribute('data-ytm-vi-audio', '0');
        if (info.origId) root.setAttribute('data-ytm-orig-audio', info.origId);
        else root.removeAttribute('data-ytm-orig-audio');
      }
    } catch (e) {}
  }

  function sameLang(a, b) {
    var la = String(a || '').toLowerCase().split('-')[0];
    var lb = String(b || '').toLowerCase().split('-')[0];
    return la && lb && la === lb;
  }

  function setParam(url, key, value) {
    var re = new RegExp('([?&])' + key + '=[^&]*');
    if (re.test(url)) return url.replace(re, '$1' + key + '=' + encodeURIComponent(value));
    return url + (url.indexOf('?') < 0 ? '?' : '&') + key + '=' + encodeURIComponent(value);
  }

  function removeParam(url, key) {
    try {
      var u = new URL(url, location.origin);
      u.searchParams.delete(key);
      return u.href;
    } catch (e) { return url; }
  }

  // Luôn ưu tiên tạo ứng viên dịch tự động (Auto CC / tlang) từ cả ASR lẫn phụ đề thủ công
  function buildTrackCandidates(tracks, lang) {
    var list = [];
    var seen = {};
    function add(track, needTlang) {
      if (!track || !track.baseUrl) return;
      var k = track.baseUrl + '|' + (needTlang ? ('tlang:' + lang) : 'direct');
      if (seen[k]) return;
      seen[k] = true;
      list.push({ track: track, needTlang: needTlang });
    }

    var asrTracks = tracks.filter(function (t) { return t.kind === 'asr'; });
    var humanTracks = tracks.filter(function (t) { return t.kind !== 'asr'; });
    var exact = tracks.filter(function (t) { return sameLang(t.languageCode, lang); });

    // 1. Dịch tự động (Auto CC) từ track ASR (ổn định nhất trên YouTube)
    asrTracks.forEach(function (t) {
      if (!sameLang(t.languageCode, lang)) add(t, true);
    });
    // 2. Track khớp sẵn ngôn ngữ đích (ASR rồi đến thủ công)
    exact.filter(function (t) { return t.kind === 'asr'; }).forEach(function (t) { add(t, false); });
    exact.filter(function (t) { return t.kind !== 'asr'; }).forEach(function (t) { add(t, false); });
    // 3. Dịch tự động (Auto CC) từ các track thủ công (English, ...)
    humanTracks.forEach(function (t) {
      if (!sameLang(t.languageCode, lang)) add(t, true);
    });
    // 4. Dự phòng ép tlang trên mọi track
    tracks.forEach(function (t) { add(t, true); });
    return list;
  }

  function textStats(text) {
    try {
      var j = JSON.parse(text);
      if (!j || !Array.isArray(j.events)) return null;
      var texts = 0;
      for (var i = 0; i < j.events.length; i++) {
        var segs = j.events[i] && j.events[i].segs;
        if (!segs) continue;
        for (var k = 0; k < segs.length; k++) {
          if (segs[k] && typeof segs[k].utf8 === 'string' && segs[k].utf8.trim()) texts++;
        }
      }
      return { events: j.events.length, texts: texts };
    } catch (e) { return null; }
  }

  function normalizePayloadForYouTranslate(rawUrl, bodyText, lang) {
    var normUrl = setParam(rawUrl, 'fmt', 'json3');
    normUrl = setParam(normUrl, 'tlang', lang);
    return { url: normUrl, bodyText: bodyText, lang: lang };
  }

  function broadcastPayload(payload) {
    if (!payload) return;
    window.postMessage({ type: 'YT_CAPTURED_DATA_RESPONSE', payload: payload }, '*');
    setTimeout(function () {
      window.postMessage({ type: 'YT_CAPTURED_DATA_RESPONSE', payload: payload }, '*');
    }, 180);
    setTimeout(function () {
      window.postMessage({ type: 'YT_CAPTURED_DATA_RESPONSE', payload: payload }, '*');
    }, 550);
  }

  function buildPayload(vid, lang) {
    var pr = playerResponseFromDom(vid) || prByVid[vid] || null;
    var ready = pr ? Promise.resolve(pr) : loadPlayerResponseFromWatch(vid).catch(function () { return null; });
    return ready.then(function (resp) {
      tick();
      var tracks = captionTracksOf(resp);
      if (!tracks.length) { log('không có caption track cho', vid); return null; }
      var picks = buildTrackCandidates(tracks, lang);
      if (!picks.length) { log('không có track khả dụng cho', lang); return null; }

      var pot = lastPotByVid[vid] || '';
      var urls = [];
      var seenUrl = {};
      picks.forEach(function (pick) {
        var base = new URL(pick.track.baseUrl, location.origin).href;
        var u = new URL(base);
        var same = location.origin + u.pathname + u.search;
        [base, same].forEach(function (raw) {
          var url = setParam(raw, 'fmt', 'json3');
          if (pot && url.indexOf('pot=') < 0) {
            url = setParam(url, 'pot', pot);
            url = setParam(url, 'c', 'MWEB');
          }
          if (pick.needTlang) url = setParam(url, 'tlang', lang);
          else url = removeParam(url, 'tlang');
          if (!seenUrl[url]) {
            seenUrl[url] = true;
            urls.push(url);
          }
        });
      });

      var chain = Promise.resolve(null);
      urls.forEach(function (url) {
        chain = chain.then(function (found) {
          if (found) return found;
          return fetchText(url, 2500).then(function (r) {
            var st = r.ok ? textStats(r.text) : null;
            var ok = !!(st && st.texts > 0);
            log('timedtext', new URL(url).host, 'status=' + r.status, 'bytes=' + r.text.length,
                st ? ('sự kiện=' + st.events + ', có chữ=' + st.texts) : 'không phải JSON3',
                ok ? 'OK' : 'bỏ qua');
            return ok ? normalizePayloadForYouTranslate(url, r.text, lang) : null;
          }, function (err) {
            log('timedtext lỗi:', String(err && err.message || err));
            return null;
          });
        });
      });
      return chain;
    });
  }

  function ensure(vid, lang) {
    var key = vid + '|' + lang;
    if (state.key === key && state.status === 'ok' && state.payload) {
      broadcastPayload(state.payload);
      return;
    }
    if (state.key === key && state.status === 'loading') return;
    var token = state.token + 1;
    state = { key: key, status: 'loading', payload: null, token: token };
    // Đồng thời yêu cầu MAIN world tự động lấy Auto CC từ trình phát (có sẵn pot token)
    window.postMessage({ type: 'YT_FORCE_AUTO_CC', lang: lang, vid: vid }, '*');
    buildPayload(vid, lang).then(function (payload) {
      if (state.token !== token) return;
      if (payload) {
        state = { key: key, status: 'ok', payload: payload, token: token };
        broadcastPayload(payload);
        log('đã có phụ đề', lang, 'cho', vid);
      } else {
        state = { key: key, status: 'fail', payload: null, token: token };
        log('chờ phụ đề Auto CC từ trình phát cho', key);
        window.postMessage({ type: 'YT_FORCE_AUTO_CC', lang: lang, vid: vid }, '*');
      }
    }).catch(function (e) {
      if (state.token === token) state = { key: key, status: 'fail', payload: null, token: token };
      log('lỗi:', String(e));
    });
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== window || !ev.data) return;
    if (ev.data.type === 'YT_GET_CAPTURED_DATA') {
      var lang = ev.data.lang || (document.documentElement && document.documentElement.getAttribute('data-ytm-target-lang')) || 'vi';
      var vid = ev.data.vid || currentVid();
      if (!lang || !vid) return;
      try { document.documentElement.setAttribute('data-ytm-target-lang', lang); } catch (e) {}
      if (state.status === 'ok' && state.key === vid + '|' + lang && state.payload) {
        broadcastPayload(state.payload);
      } else {
        ensure(vid, lang);
      }
    } else if (ev.data.type === 'YT_POT_SEEN' && ev.data.vid && ev.data.pot) {
      lastPotByVid[ev.data.vid] = ev.data.pot;
    } else if (ev.data.type === 'YT_CAPTURED_DATA_RESPONSE' && ev.data.payload && ev.data.fromMainAutoCC) {
      var p = ev.data.payload;
      var vNow = currentVid();
      if (p.lang && vNow) {
        state = { key: vNow + '|' + p.lang, status: 'ok', payload: p, token: state.token + 1 };
      }
    }
  });

  setTimeout(function () { tick(); setInterval(tick, 1000); }, 1000);
})();
