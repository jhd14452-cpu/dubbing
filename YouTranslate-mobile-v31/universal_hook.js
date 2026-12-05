/* YouTranslate Mobile v31 - Universal Subtitle Network & Player Hook (MAIN World) */
(function () {
  'use strict';
  if (window.__YTM_UNI_HOOK__) return;
  const host = (location.hostname || '').toLowerCase();
  if (host === 'www.youtube.com' || host === 'm.youtube.com') return;
  window.__YTM_UNI_HOOK__ = 1;

  const SKIP_FLAG = 'ytm_skip=1';
  const EVENT_CAP = 'ytm-uni-capture';
  const EVENT_READY = 'ytm-uni-ready';
  const EVENT_PROBE = 'ytm-uni-probe';
  const PENDING = [];
  const MAX_PENDING = 50;
  let listenerReady = false;

  const URL_RULES = [
    { id: 'vtt', re: /\.(?:vtt|webvtt)(?:\?|$|#)|\/video-captions-webvtt\/|\/rec\/play\/vtt|\/closed-captions\/.*\/.*\.vtt|\/media-transcripts\/.*\.vtt/i },
    { id: 'srt', re: /\.srt(?:\?|$|#)/i },
    { id: 'ass', re: /\.(?:ass|ssa)(?:\?|$|#)/i },
    { id: 'm3u8', re: /\.m3u8(?:\?|$|#)|cdn\.qstv\.on\.epicgames\.com/i },
    { id: 'mpd', re: /\.mpd(?:\?|$|#)|okcdn\.ru\/.*\basubs=y\b/i },
    { id: 'timedtext', re: /\/timedtext(?:\?|$)|\/api\/timedtext/i },
    { id: 'bilibili', re: /api\.bilibili\.com\/x\/(?:player\/(?:wbi\/)?v2|v2\/subtitle\/web\/view)|aisubtitle\.hdslb\.com|i0\.hdslb\.com\/bfs\/subtitle\/|\.bcc(?:\?|$)/i },
    { id: 'bilibili_intl', re: /api\.bilibili\.tv\/intl\/gateway\/web\/v2\/subtitle|api\.global\.bilibili\.com\/.*subtitle|bstarstatic\.com\/.*(?:subtitle|caption).*\.(?:json|vtt|srt)|biliintl\.com\/.*subtitle/i },
    { id: 'udemy', re: /udemy\.(?:com|cn)\/api-2\.0\/users\/me\/subscribed-courses\/[^/]+\/lectures\/\d+/i },
    { id: 'wistia', re: /fast\.wistia\.com\/embed\/captions\/[^/?]+\.json/i },
    { id: 'vimeo', re: /captions\.vimeo\.com|player\.vimeo\.com\/video\/\d+\/config/i },
    { id: 'brightcove', re: /edge\.api\.brightcove\.com\/playback\/v1\/accounts\/[^/]+\/videos\//i },
    { id: 'twitter', re: /(?:twitter\.com|x\.com)\/i\/api\/graphql\/[^/]+\/(?:TweetDetail|TweetResultByRestId|HomeTimeline|HomeLatestTimeline|UserTweets|ListLatestTweetsTimeline|SearchTimeline)/i },
    { id: 'facebook', re: /facebook\.com\/api\/graphql\//i },
    { id: 'dropbox', re: /\/p\/transcript\//i },
    { id: 'mslearn', re: /learn\.microsoft\.com\/api\/video\/public\/v1\/entries\//i },
    { id: 'movebox', re: /(?:aoneroom\.com|movebox\.run)\/wefeed-h5api-bff\/subject\/caption/i },
    { id: 'circle', re: /\/internal_api\/(?:spaces\/[^/]+\/posts|courses\/[^/]+\/sections\/[^/]+\/lessons)/i }
  ];

  function matchRule(url) {
    if (!url || typeof url !== 'string' || url.includes(SKIP_FLAG)) return null;
    if (/social-bookmarks/i.test(url)) return null;
    for (let i = 0; i < URL_RULES.length; i++) {
      if (URL_RULES[i].re.test(url)) return URL_RULES[i].id;
    }
    return null;
  }

  function emit(payload) {
    try {
      if (!listenerReady) {
        PENDING.push(payload);
        if (PENDING.length > MAX_PENDING) PENDING.shift();
      }
      window.dispatchEvent(new CustomEvent(EVENT_CAP, { detail: payload }));
    } catch (e) {}
  }

  function inspectBodyAndEmit(ruleId, url, body, contentType) {
    if (!body || typeof body !== 'string') return;
    const trimmed = body.trim();
    if (!trimmed || trimmed.length > 6 * 1024 * 1024) return;

    if (ruleId === 'facebook') {
      if (!/(sideLoadCaptionsUrl|captions_url|captionsUrl|video_subtitles_uri|<MPD)/i.test(trimmed)) return;
    } else if (ruleId === 'twitter') {
      if (!trimmed.includes('application/x-mpegURL')) return;
    } else if (ruleId === 'm3u8') {
      if (!trimmed.startsWith('#EXTM3U')) return;
    }

    emit({
      ruleId,
      url,
      contentType: contentType || '',
      body: trimmed,
      ts: Date.now()
    });
  }

  // Hook window.fetch safely
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = async function (...args) {
        const res = await origFetch.apply(this, args);
        try {
          const req = args[0];
          const url = typeof req === 'string' ? req : (req && req.url) || (res && res.url) || '';
          const ruleId = matchRule(url);
          if (ruleId && res && res.ok) {
            const ct = (res.headers && res.headers.get('content-type')) || '';
            res.clone().text().then((txt) => inspectBodyAndEmit(ruleId, url, txt, ct)).catch(() => {});
          }
        } catch (e) {}
        return res;
      };
    }
  } catch (e) {}

  // Hook XMLHttpRequest safely
  try {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      try {
        this.__ytmUniUrl = typeof url === 'string' ? url : String(url || '');
      } catch (e) {}
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      try {
        const url = this.__ytmUniUrl || '';
        const ruleId = matchRule(url);
        if (ruleId && !this.__ytmUniBound) {
          this.__ytmUniBound = true;
          this.addEventListener('load', () => {
            try {
              if (this.status >= 200 && this.status < 400 && (!this.responseType || this.responseType === 'text')) {
                const ct = this.getResponseHeader ? (this.getResponseHeader('content-type') || '') : '';
                inspectBodyAndEmit(ruleId, this.responseURL || url, this.responseText, ct);
              }
            } catch (e) {}
          }, { once: true });
        }
      } catch (e) {}
      return origSend.apply(this, args);
    };
  } catch (e) {}

  // Kinescope early capture
  if (host === 'kinescope.io' || host.endsWith('.kinescope.io')) {
    try {
      const handlePlayer = (player) => {
        if (!player || typeof player !== 'object') return;
        try {
          if (typeof player.getPlaylistItem === 'function') {
            Promise.resolve(player.getPlaylistItem()).then((item) => {
              if (item) emit({ ruleId: 'kinescope', url: location.href, contentType: 'application/json', body: JSON.stringify(item), ts: Date.now() });
            }).catch(() => {});
          }
        } catch (e) {}
      };
      const arr = Array.isArray(window.KinescopePlayerCreatedHandlers) ? window.KinescopePlayerCreatedHandlers : [];
      window.KinescopePlayerCreatedHandlers = arr;
      arr.push(handlePlayer);
      const prevCb = window.onKinescopePlayerCreated;
      window.onKinescopePlayerCreated = function (player, ...rest) {
        try { if (typeof prevCb === 'function') prevCb.call(window, player, ...rest); } finally { handlePlayer(player); }
      };
    } catch (e) {}
  }

  // Probe page globals on demand (Bilibili desktop/mobile/intl, Wistia, JWPlayer)
  function probeGlobals() {
    try {
      const st = window.__INITIAL_STATE__;
      if (st && typeof st === 'object') {
        const subs =
          (st.videoData && st.videoData.subtitle && st.videoData.subtitle.list) ||
          (st.data && st.data.subtitle && st.data.subtitle.subtitles) ||
          (st.video && st.video.viewInfo && st.video.viewInfo.subtitle && st.video.viewInfo.subtitle.list) ||
          (st.reduxAsyncConnect && st.reduxAsyncConnect.videoInfo && st.reduxAsyncConnect.videoInfo.subtitle && st.reduxAsyncConnect.videoInfo.subtitle.list);
        if (Array.isArray(subs) && subs.length) {
          emit({ ruleId: 'bilibili_global', url: location.href, contentType: 'application/json', body: JSON.stringify({ subtitles: subs }), ts: Date.now() });
        } else {
          const aid =
            (st.videoData && st.videoData.aid) ||
            (st.video && st.video.viewInfo && st.video.viewInfo.aid) ||
            (st.reduxAsyncConnect && st.reduxAsyncConnect.videoInfo && st.reduxAsyncConnect.videoInfo.aid) ||
            (st.epInfo && st.epInfo.aid) ||
            st.aid;
          const cid =
            (st.videoData && st.videoData.cid) ||
            (st.video && st.video.viewInfo && st.video.viewInfo.cid) ||
            (st.reduxAsyncConnect && st.reduxAsyncConnect.videoInfo && st.reduxAsyncConnect.videoInfo.cid) ||
            (st.epInfo && st.epInfo.cid) ||
            st.cid;
          if (aid && cid) {
            emit({
              ruleId: 'bilibili_ids',
              url: location.href,
              contentType: 'application/json',
              body: JSON.stringify({ aid, cid }),
              ts: Date.now()
            });
          }
        }
      }
    } catch (e) {}

    try {
      // Bilibili.tv international page state / URL aid extraction
      if (host === 'bilibili.tv' || host.endsWith('.bilibili.tv')) {
        const mPlay = location.pathname.match(/\/(?:video|play\/\d+)\/(\d+)/);
        if (mPlay && mPlay[1]) {
          emit({
            ruleId: 'bilibili_intl_id',
            url: location.href,
            contentType: 'application/json',
            body: JSON.stringify({ id: mPlay[1], isEp: /\/play\//.test(location.pathname) }),
            ts: Date.now()
          });
        }
      }
    } catch (e) {}

    try {
      if (window.Wistia && typeof window.Wistia.api === 'function') {
        const all = typeof window.Wistia.api.all === 'function' ? window.Wistia.api.all() : [];
        for (let i = 0; i < all.length; i++) {
          const hid = all[i] && typeof all[i].hashedId === 'function' ? all[i].hashedId() : '';
          if (hid) {
            emit({ ruleId: 'wistia_id', url: location.href, contentType: 'application/json', body: JSON.stringify({ hashedId: hid }), ts: Date.now() });
          }
        }
      }
    } catch (e) {}

    try {
      if (typeof window.jwplayer === 'function') {
        const jw = window.jwplayer();
        if (jw && typeof jw.getPlaylistItem === 'function') {
          const item = jw.getPlaylistItem();
          if (item && Array.isArray(item.tracks) && item.tracks.length) {
            emit({ ruleId: 'jwplayer', url: location.href, contentType: 'application/json', body: JSON.stringify({ tracks: item.tracks }), ts: Date.now() });
          }
        }
      }
    } catch (e) {}
  }

  window.addEventListener(EVENT_READY, () => {
    listenerReady = true;
    while (PENDING.length) {
      const item = PENDING.shift();
      try { window.dispatchEvent(new CustomEvent(EVENT_CAP, { detail: item })); } catch (e) {}
    }
    probeGlobals();
  });

  window.addEventListener(EVENT_PROBE, () => {
    probeGlobals();
  });
})();
