/* YouTranslate mobile audio & Auto-CC engine (v14, MAIN world, chỉ m.youtube.com).
   1) Xóa phần "Bản âm thanh" (Multi-Audio Track) trên YouTube, CHỈ để lại nếu video có bản âm thanh Tiếng Việt:
      - Kiểm tra cả adaptiveFormats lẫn player.getAvailableAudioTracks().
      - Nếu KHÔNG có bản âm thanh Tiếng Việt: lọc bỏ các audioTrack phụ khỏi adaptiveFormats,
        chuyển trình phát về bản âm thanh gốc (Original) và đặt data-ytm-vi-audio="0" để ẩn mục
        "Bản âm thanh" khỏi menu của YouTube.
      - Nếu CÓ bản âm thanh Tiếng Việt: đặt data-ytm-vi-audio="1" và giữ nguyên tính năng Bản âm thanh.
   2) Khi mở video luôn tự động mở CC & Tự động chuyển sang CC Auto (tlang=<targetLang>&fmt=json3):
      - Tự động bật CC khi mở video mới (toggleSubtitlesOn + setOption('captions', 'track', ...) với
        translationLanguage + bật nút .ytm-closed-captioning-button nếu đang tắt).
      - Viết lại trực tiếp URL XHR & fetch /api/timedtext của trình phát để luôn gắn fmt=json3 và
        tlang=<targetLang> (ngay cả khi trình phát đang ở phụ đề English hay Vietnamese), đồng thời
        lưu bộ đệm bền vững để cung cấp ngay cho inject.js khi bấm dịch. */
(function () {
  'use strict';
  if (window.__ytmMainAudioLoaded) return;
  window.__ytmMainAudioLoaded = true;
  if (location.hostname !== 'm.youtube.com') return;

  var savedPayloads = {};     // (vid + '|' + lang) -> payload
  var lastSignedUrlByVid = {}; // vid -> full signed timedtext URL
  var lastPotByVid = {};       // vid -> pot token
  var inflight = {};
  var autoCCAppliedVid = '';
  var audioAppliedVid = '';
  var retryCountForVid = 0;

  function currentVid() {
    try { return new URLSearchParams(location.search).get('v') || ''; } catch (e) { return ''; }
  }

  function ytmShowAudioTracks() {
    try { if (localStorage.getItem('ytm-show-audio') === '1') return true; } catch (e) {}
    return !!(document.documentElement && document.documentElement.getAttribute('data-ytm-show-audio') === '1');
  }

  function targetLangNow(explicitLang) {
    if (explicitLang) return explicitLang;
    try {
      return (document.documentElement && document.documentElement.getAttribute('data-ytm-target-lang')) || 'vi';
    } catch (e) { return 'vi'; }
  }

  function sameLang(a, b) {
    var la = String(a || '').toLowerCase().split('-')[0];
    var lb = String(b || '').toLowerCase().split('-')[0];
    return !!(la && lb && la === lb);
  }

  function setParam(url, key, value) {
    var re = new RegExp('([?&])' + key + '=[^&]*');
    if (re.test(url)) return url.replace(re, '$1' + key + '=' + encodeURIComponent(value));
    return url + (url.indexOf('?') < 0 ? '?' : '&') + key + '=' + encodeURIComponent(value);
  }

  function hasValidJson3Text(text) {
    try {
      var j = JSON.parse(text);
      if (!j || !Array.isArray(j.events)) return false;
      for (var i = 0; i < j.events.length; i++) {
        var segs = j.events[i] && j.events[i].segs;
        if (!segs) continue;
        for (var k = 0; k < segs.length; k++) {
          if (segs[k] && typeof segs[k].utf8 === 'string' && segs[k].utf8.trim()) return true;
        }
      }
      return false;
    } catch (e) { return false; }
  }

  // ---------- PHẦN 1: XỬ LÝ BẢN ÂM THANH (CHỈ GIỮ LẠI NẾU CÓ TIẾNG VIỆT) ----------
  function isVietnameseTrack(t) {
    if (!t) return false;
    try {
      var id = String(t.id || t.audioTrackId || t.languageCode || t.lang || '').toLowerCase();
      var name = String(t.displayName || t.name || t.label || '').toLowerCase();
      if (/^vi([-_.]|$)/.test(id) || /(^|[^a-z])vi([-_.0-9]|$)/.test(id)) return true;
      if (name.indexOf('tiếng việt') >= 0 || name.indexOf('vietnamese') >= 0) return true;
      var raw = JSON.stringify(t).toLowerCase();
      if (raw.indexOf('tiếng việt') >= 0 || raw.indexOf('vietnamese') >= 0 || /"vi([-_][a-z]+)?(\.\d+)?"/.test(raw)) return true;
    } catch (e) {}
    return false;
  }

  function isOriginalTrack(t, origId) {
    if (!t) return false;
    if (t.audioIsDefault || t.isDefault) return true;
    var id = String(t.id || t.audioTrackId || '');
    if (origId && id === origId) return true;
    var name = String(t.displayName || t.name || t.label || '');
    if (/original|gốc/i.test(name)) return true;
    try {
      if (/original|gốc|"isdefault":true|"audioisdefault":true/i.test(JSON.stringify(t))) return true;
    } catch (e) {}
    return false;
  }

  // Lọc adaptiveFormats trong playerResponse nếu không có bản âm thanh Tiếng Việt
  function sanitizePlayerResponseAudio(pr) {
    try {
      var f = pr && pr.streamingData && pr.streamingData.adaptiveFormats;
      if (!Array.isArray(f)) return pr;
      var trackIds = {}, count = 0, hasVi = false, origId = '', firstId = '';
      for (var i = 0; i < f.length; i++) {
        var at = f[i] && f[i].audioTrack;
        if (at && at.id) {
          if (!firstId) firstId = at.id;
          if (!trackIds[at.id]) { trackIds[at.id] = true; count++; }
          if (at.audioIsDefault && !origId) origId = at.id;
          if (isVietnameseTrack(at)) hasVi = true;
        }
      }
      if (ytmShowAudioTracks()) {
        if (document.documentElement) document.documentElement.setAttribute('data-ytm-vi-audio', hasVi ? '1' : '0');
        return pr;
      }
      if (document.documentElement) {
        document.documentElement.setAttribute('data-ytm-vi-audio', '0');
      }
      // Luôn bỏ bản âm thanh phụ, kể cả khi video có tiếng Việt, để lồng tiếng không bị kẹt.
      if (count > 1) {
        var keepId = origId || firstId;
        var filtered = [];
        for (var j = 0; j < f.length; j++) {
          var fmt = f[j];
          if (fmt && fmt.audioTrack && fmt.audioTrack.id) {
            if (fmt.audioTrack.id !== keepId) continue;
            try { delete fmt.audioTrack; } catch (e) {}
          }
          filtered.push(fmt);
        }
        if (filtered.length > 0) pr.streamingData.adaptiveFormats = filtered;
      }
    } catch (e) {}
    return pr;
  }

  // Hook ytInitialPlayerResponse ngay khi trang gán biến
  try {
    var _ytPr = window.ytInitialPlayerResponse;
    if (_ytPr) sanitizePlayerResponseAudio(_ytPr);
    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true,
      enumerable: true,
      get: function () { return _ytPr; },
      set: function (v) { _ytPr = sanitizePlayerResponseAudio(v); }
    });
  } catch (e) {}

  function pickOriginalAudioTrack(tracks) {
    if (!Array.isArray(tracks) || !tracks.length) return null;
    var origId = (document.documentElement && document.documentElement.getAttribute('data-ytm-orig-audio')) || '';
    for (var i = 0; i < tracks.length; i++) {
      if (isOriginalTrack(tracks[i], origId)) return tracks[i];
    }
    return tracks[0];
  }

  function hookPlayerAudioMethods(p) {
    if (!p || p.__ytmAudioHookedV29) return;
    if (typeof p.getAvailableAudioTracks === 'function') {
      var origGetTracks = p.getAvailableAudioTracks;
      p.getAvailableAudioTracks = function () {
        var list = origGetTracks.apply(this, arguments) || [];
        if (ytmShowAudioTracks()) return list;
        var orig = pickOriginalAudioTrack(list);
        return orig ? [orig] : [];
      };
    }
    if (typeof p.setAudioTrack === 'function') {
      var origSetTrack = p.setAudioTrack;
      p.setAudioTrack = function (track) {
        if (ytmShowAudioTracks()) {
          return origSetTrack.apply(this, arguments);
        }
        var rawList = (typeof p.__ytmRawGetTracks === 'function') ? (p.__ytmRawGetTracks() || []) : [];
        var orig = pickOriginalAudioTrack(rawList) || track;
        return origSetTrack.call(this, orig);
      };
    }
    if (typeof p.getAvailableAudioTracks === 'function' || typeof p.setAudioTrack === 'function') {
      p.__ytmAudioHookedV29 = true;
    }
  }

  function enforceAudioTrackPolicy(vid) {
    try {
      var p = document.getElementById('movie_player') || document.querySelector('.html5-video-player');
      if (!p) return;
      if (!p.__ytmRawGetTracks && typeof p.getAvailableAudioTracks === 'function') {
        p.__ytmRawGetTracks = p.getAvailableAudioTracks.bind(p);
      }
      if (!p.__ytmRawSetTrack && typeof p.setAudioTrack === 'function') {
        p.__ytmRawSetTrack = p.setAudioTrack.bind(p);
      }
      hookPlayerAudioMethods(p);

      var rawTracks = (typeof p.__ytmRawGetTracks === 'function') ? (p.__ytmRawGetTracks() || []) : [];
      var hasVi = false;
      for (var i = 0; i < rawTracks.length; i++) {
        if (isVietnameseTrack(rawTracks[i])) hasVi = true;
      }
      if (ytmShowAudioTracks()) {
        if (document.documentElement) document.documentElement.setAttribute('data-ytm-vi-audio', hasVi ? '1' : '0');
        return;
      }
      if (document.documentElement) {
        document.documentElement.setAttribute('data-ytm-vi-audio', '0');
      }
      if (rawTracks.length > 1 && typeof p.__ytmRawSetTrack === 'function') {
        var targetOrig = pickOriginalAudioTrack(rawTracks);
        var curTrack = (typeof p.getAudioTrack === 'function') ? p.getAudioTrack() : null;
        var curId = curTrack && (curTrack.id || curTrack.audioTrackId || '');
        var wantId = targetOrig && (targetOrig.id || targetOrig.audioTrackId || '');
        if (targetOrig && (audioAppliedVid !== vid || (curId && wantId && curId !== wantId))) {
          audioAppliedVid = vid;
          p.__ytmRawSetTrack(targetOrig);
        }
      }
    } catch (e) {}
  }

  // ---------- PHẦN 2: TỰ ĐỘNG MỞ CC & CHUYỂN SANG AUTO CC ----------
  function saveAndBroadcast(vid, lang, rawUrl, bodyText) {
    if (!vid || !lang || !bodyText || !hasValidJson3Text(bodyText)) return null;
    var cleanUrl = String(rawUrl || '').replace(/([?&])__ytm_auto=1(&|$)/, '$1').replace(/[?&]$/, '');
    cleanUrl = setParam(cleanUrl, 'fmt', 'json3');
    cleanUrl = setParam(cleanUrl, 'tlang', lang);
    var payload = { url: cleanUrl, bodyText: bodyText, lang: lang };
    savedPayloads[vid + '|' + lang] = payload;
    window.__YT_CAPTURED_DATA__ = payload;
    window.postMessage({ type: 'YT_CAPTURED_DATA_RESPONSE', payload: payload, fromMainAutoCC: true }, '*');
    return payload;
  }

  function rewriteTimedtextUrlForAutoCC(rawUrl) {
    try {
      if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.indexOf('/api/timedtext') < 0) return rawUrl;
      if (rawUrl.indexOf('__ytm_auto=1') >= 0) return rawUrl;
      var u = new URL(rawUrl, location.origin);
      var v = u.searchParams.get('v') || currentVid();
      var pot = u.searchParams.get('pot');
      if (v) {
        lastSignedUrlByVid[v] = u.href;
        if (pot) {
          lastPotByVid[v] = pot;
          window.postMessage({ type: 'YT_POT_SEEN', vid: v, pot: pot }, '*');
        }
      }
      var targetLang = targetLangNow();
      var srcLang = u.searchParams.get('lang') || '';
      u.searchParams.set('fmt', 'json3');
      if (srcLang && !sameLang(srcLang, targetLang)) {
        u.searchParams.set('tlang', targetLang);
      }
      return u.href;
    } catch (e) { return rawUrl; }
  }

  var realFetch = window.fetch;
  try {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      var args = [].slice.call(arguments);
      try {
        if (typeof url === 'string' && url.indexOf('timedtext') >= 0) {
          var newUrl = rewriteTimedtextUrlForAutoCC(url);
          args[1] = newUrl;
          this.__ytmTimedtextUrl = newUrl;
        }
      } catch (e) {}
      return origOpen.apply(this, args);
    };
    XMLHttpRequest.prototype.send = function () {
      try {
        var u = this.__ytmTimedtextUrl || this.__timedtextUrl;
        if (u && typeof u === 'string' && u.indexOf('timedtext') >= 0 && !this.__ytmLoadHooked) {
          this.__ytmLoadHooked = true;
          this.addEventListener('load', function () {
            try {
              var txt = typeof this.responseText === 'string' ? this.responseText : '';
              var parsed = new URL(u, location.origin);
              var vid = parsed.searchParams.get('v') || currentVid();
              var tl = targetLangNow();
              if (txt && hasValidJson3Text(txt)) {
                saveAndBroadcast(vid, tl, u, txt);
              } else if (vid) {
                fetchAutoTranslatedFromSignedUrl(lastSignedUrlByVid[vid] || u, tl, vid);
              }
            } catch (e) {}
          });
        }
      } catch (e) {}
      return origSend.apply(this, arguments);
    };
  } catch (e) {}

  try {
    window.fetch = function (input, init) {
      var args = [].slice.call(arguments);
      var rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
      var isTimedtext = rawUrl && rawUrl.indexOf('/api/timedtext') >= 0 && rawUrl.indexOf('__ytm_auto=1') < 0;
      var isPlayerApi = rawUrl && rawUrl.indexOf('/youtubei/v1/player') >= 0;
      if (isTimedtext) {
        var rewritten = rewriteTimedtextUrlForAutoCC(rawUrl);
        if (typeof input === 'string') args[0] = rewritten;
        rawUrl = rewritten;
      }
      return realFetch.apply(this, args).then(function (res) {
        try {
          if (isTimedtext) {
            res.clone().text().then(function (txt) {
              var u = new URL(rawUrl, location.origin);
              var vid = u.searchParams.get('v') || currentVid();
              var tl = targetLangNow();
              if (txt && hasValidJson3Text(txt)) {
                saveAndBroadcast(vid, tl, rawUrl, txt);
              } else if (vid) {
                fetchAutoTranslatedFromSignedUrl(lastSignedUrlByVid[vid] || rawUrl, tl, vid);
              }
            }).catch(function () {});
          } else if (isPlayerApi && !ytmShowAudioTracks()) {
            return res.clone().json().then(function (data) {
              var cleaned = sanitizePlayerResponseAudio(data);
              var headers = new Headers(res.headers);
              headers.delete('content-length');
              return new Response(JSON.stringify(cleaned), {
                status: res.status,
                statusText: res.statusText,
                headers: headers
              });
            }).catch(function () { return res; });
          }
        } catch (e) {}
        return res;
      });
    };
  } catch (e) {}

  function fetchAutoTranslatedFromSignedUrl(baseUrl, lang, vid) {
    try {
      if (!baseUrl) return Promise.resolve(null);
      var u = new URL(baseUrl, location.origin);
      if (vid && u.searchParams.get('v') && u.searchParams.get('v') !== vid) return Promise.resolve(null);
      var pot = lastPotByVid[vid] || u.searchParams.get('pot') || '';
      var srcLang = u.searchParams.get('lang') || '';
      var url = setParam(u.href, 'fmt', 'json3');
      if (pot && url.indexOf('pot=') < 0) {
        url = setParam(url, 'pot', pot);
        url = setParam(url, 'c', 'MWEB');
      }
      if (!sameLang(srcLang, lang)) {
        url = setParam(url, 'tlang', lang);
      } else {
        var u2 = new URL(url);
        u2.searchParams.delete('tlang');
        url = u2.href;
      }
      url = setParam(url, '__ytm_auto', '1');
      var key = vid + '|' + lang + '|' + url;
      if (inflight[key]) return inflight[key];
      inflight[key] = realFetch(url, { credentials: 'include' })
        .then(function (r) { return r.ok ? r.text() : ''; })
        .then(function (txt) {
          if (txt && hasValidJson3Text(txt)) {
            return saveAndBroadcast(vid, lang, url, txt);
          }
          return null;
        })
        .catch(function () { return null; })
        .finally(function () { delete inflight[key]; });
      return inflight[key];
    } catch (e) { return Promise.resolve(null); }
  }

  function tracksFromMainPlayer(vid) {
    try {
      var p = document.getElementById('movie_player') || document.querySelector('.html5-video-player');
      var pr = (p && typeof p.getPlayerResponse === 'function' && p.getPlayerResponse())
        || window.ytInitialPlayerResponse;
      if (pr && pr.videoDetails && pr.videoDetails.videoId === vid) {
        sanitizePlayerResponseAudio(pr);
        var list = pr.captions && pr.captions.playerCaptionsTracklistRenderer;
        if (list && Array.isArray(list.captionTracks)) return list.captionTracks;
      }
    } catch (e) {}
    return [];
  }

  function activateAutoCCOnPlayer(vid, lang, force) {
    try {
      var v = vid || currentVid();
      var l = targetLangNow(lang);
      if (!v) return;

      var p = document.getElementById('movie_player') || document.querySelector('.html5-video-player');
      if (p) {
        if (typeof p.loadModule === 'function') p.loadModule('captions');
        if (typeof p.toggleSubtitlesOn === 'function') p.toggleSubtitlesOn();

        if (typeof p.getOption === 'function' && typeof p.setOption === 'function') {
          var tracklist = p.getOption('captions', 'tracklist') || p.getOption('cc', 'tracklist') || [];
          if (Array.isArray(tracklist) && tracklist.length > 0) {
            var asr = tracklist.filter(function (t) { return t.kind === 'asr'; })[0];
            var baseTrack = asr || tracklist[0];
            if (baseTrack) {
              var trObj = Object.assign({}, baseTrack);
              if (!sameLang(baseTrack.languageCode, l)) {
                trObj.translationLanguage = {
                  languageCode: l,
                  languageName: l === 'vi' ? 'Tiếng Việt' : l
                };
              }
              p.setOption('captions', 'track', trObj);
              autoCCAppliedVid = v;
            }
          }
        }
      }

      var ccBtn = document.querySelector('.player-controls-top .ytm-closed-captioning-button')
        || document.querySelector('button.ytm-closed-captioning-button');
      if (ccBtn && ccBtn.getAttribute('aria-pressed') === 'false') {
        ccBtn.click();
        autoCCAppliedVid = v;
      }

      if (savedPayloads[v + '|' + l]) {
        window.__YT_CAPTURED_DATA__ = savedPayloads[v + '|' + l];
        window.postMessage({ type: 'YT_CAPTURED_DATA_RESPONSE', payload: savedPayloads[v + '|' + l], fromMainAutoCC: true }, '*');
        if (!force) return;
      }

      if (lastSignedUrlByVid[v]) {
        fetchAutoTranslatedFromSignedUrl(lastSignedUrlByVid[v], l, v);
      }

      var tracks = tracksFromMainPlayer(v);
      if (tracks.length) {
        var asrList = tracks.filter(function (t) { return t.kind === 'asr'; });
        var exactList = tracks.filter(function (t) { return sameLang(t.languageCode, l); });
        var ordered = asrList.concat(exactList).concat(tracks);
        var chain = Promise.resolve(null);
        ordered.forEach(function (t) {
          if (!t || !t.baseUrl) return;
          chain = chain.then(function (found) {
            if (found) return found;
            return fetchAutoTranslatedFromSignedUrl(t.baseUrl, l, v);
          });
        });
      }
    } catch (e) {}
  }

  var lastWatchedVid = '';
  setInterval(function () {
    var v = currentVid();
    if (!v) return;
    if (v !== lastWatchedVid) {
      lastWatchedVid = v;
      autoCCAppliedVid = '';
      audioAppliedVid = '';
      retryCountForVid = 0;
    }
    enforceAudioTrackPolicy(v);
    var l = targetLangNow();
    if (autoCCAppliedVid !== v || (!savedPayloads[v + '|' + l] && retryCountForVid < 6)) {
      retryCountForVid++;
      activateAutoCCOnPlayer(v, l, false);
    }
  }, 900);

  window.addEventListener('message', function (ev) {
    if (ev.source !== window || !ev.data) return;
    var d = ev.data;
    if (d.type === 'YT_AUDIO_CMD') {
      var hasVi = document.documentElement && document.documentElement.getAttribute('data-ytm-vi-audio') === '1';
      window.postMessage({
        type: 'YT_AUDIO_RESULT',
        cmd: d.cmd,
        result: hasVi ? 'giữ bản âm thanh Tiếng Việt' : 'đã xóa bản âm thanh phụ (chỉ giữ bản gốc)'
      }, '*');
    } else if (d.type === 'YT_GET_CAPTURED_DATA' || d.type === 'YT_FORCE_AUTO_CC') {
      var v = d.vid || currentVid();
      var l = targetLangNow(d.lang);
      if (v && l && savedPayloads[v + '|' + l]) {
        window.__YT_CAPTURED_DATA__ = savedPayloads[v + '|' + l];
        window.postMessage({ type: 'YT_CAPTURED_DATA_RESPONSE', payload: savedPayloads[v + '|' + l], fromMainAutoCC: true }, '*');
      } else {
        activateAutoCCOnPlayer(v, l, true);
      }
    } else if (d.type === 'YTM_SYNC_SHOW_AUDIO') {
      audioAppliedVid = '';
      var vSync = currentVid();
      if (vSync) enforceAudioTrackPolicy(vSync);
    } else if (d.type === 'YT_RESET_CAPTURED_DATA') {
      var vNow = currentVid();
      var lNow = targetLangNow();
      if (vNow && lNow && savedPayloads[vNow + '|' + lNow]) {
        window.__YT_CAPTURED_DATA__ = savedPayloads[vNow + '|' + lNow];
      }
    }
  });
})();
