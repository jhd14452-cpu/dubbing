(function () {
  'use strict';
  var style = document.createElement('style');
  style.textContent = '#ytm-audio-pref,#ytm-v30-panel{box-sizing:border-box;width:100%;max-width:400px;border-top:1px solid #e5e7eb;background:#fff;padding:12px 16px 14px;font-family:Inter,system-ui,-apple-system,sans-serif}'
    + '.ytm-row{display:flex;align-items:center;justify-content:space-between;gap:12px}'
    + '.ytm-title{font-size:14px;font-weight:700;color:#111827}'
    + '.ytm-desc{margin-top:2px;font-size:12px;line-height:1.35;color:#6b7280}'
    + '.ytm-sw{width:44px;height:26px;border:0;border-radius:999px;background:#d1d5db;padding:0;position:relative;cursor:pointer;flex-shrink:0}'
    + '.ytm-sw span{position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:50%;background:#fff;transition:left .15s ease}'
    + '.ytm-sw.on{background:#e11d2e}'
    + '.ytm-sw.on.blue{background:#2563eb}'
    + '.ytm-sw.on span{left:21px}'
    + '.ytm-v30-sub{margin-top:10px;padding-top:10px;border-top:1px dashed #e5e7eb}'
    + '.ytm-actions{display:flex;gap:6px;margin-top:8px}'
    + '.ytm-btn{padding:6px 10px;border-radius:8px;border:1px solid #d1d5db;background:#f9fafb;color:#111827;font-size:12px;font-weight:600;cursor:pointer}'
    + '.ytm-btn.full{flex:1}'
    + '.ytm-btn.primary{background:#2563eb;border-color:#2563eb;color:#fff}'
    + '.ytm-btn.green{background:#059669;border-color:#059669;color:#fff}'
    + '.ytm-btn.danger{border-color:#fca5a5;color:#b91c1c;background:#fef2f2}'
    + '.ytm-pron-inputs{display:flex;gap:6px;margin-top:8px}'
    + '.ytm-pron-inputs input{flex:1;min-width:0;padding:6px 8px;border:1px solid #d1d5db;border-radius:8px;font-size:12px}'
    + '.ytm-pron-list{margin-top:8px;max-height:110px;overflow-y:auto}'
    + '.ytm-pron-row{display:flex;justify-content:space-between;align-items:center;font-size:12px;padding:4px 8px;background:#f3f4f6;border-radius:6px;margin-bottom:4px}'
    + '.ytm-pron-del{border:0;background:transparent;color:#dc2626;font-size:15px;font-weight:700;cursor:pointer}';

  function broadcastToTabs(msg) {
    try {
      if (chrome.tabs && chrome.tabs.query) {
        chrome.tabs.query({}, function (tabs) {
          if (!Array.isArray(tabs)) return;
          for (var i = 0; i < tabs.length; i++) {
            if (tabs[i] && tabs[i].id) {
              try {
                chrome.tabs.sendMessage(tabs[i].id, msg, function () { void chrome.runtime.lastError; });
              } catch (e) {}
            }
          }
        });
      }
    } catch (e) {}
  }

  function sendToActiveTab(msg, cb) {
    try {
      if (chrome.tabs && chrome.tabs.query) {
        chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
          var tab = tabs && tabs[0];
          if (!tab || !tab.id) { if (cb) cb(false); return; }
          try {
            chrome.tabs.sendMessage(tab.id, msg, function (res) {
              var err = chrome.runtime.lastError;
              if (cb) cb(!err, res);
            });
          } catch (e) { if (cb) cb(false); }
        });
      } else if (cb) cb(false);
    } catch (e) { if (cb) cb(false); }
  }

  var currentHost = '';
  function detectCurrentHost(cb) {
    try {
      if (chrome.tabs && chrome.tabs.query) {
        chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
          var u = tabs && tabs[0] && tabs[0].url;
          try { currentHost = u ? new URL(u).hostname.toLowerCase() : ''; } catch (e) { currentHost = ''; }
          cb(currentHost);
        });
      } else cb('');
    } catch (e) { cb(''); }
  }

  function renderAudioPref(on) {
    var box = document.getElementById('ytm-audio-pref');
    if (!box) {
      document.documentElement.appendChild(style);
      box = document.createElement('div');
      box.id = 'ytm-audio-pref';
      box.innerHTML = '<div class="ytm-row"><div><div class="ytm-title">Bản âm thanh</div><div class="ytm-desc">Bật để hiện, tắt để ẩn &amp; vô hiệu hóa hoàn toàn trên YouTube</div></div><button type="button" id="ytm-audio-sw" class="ytm-sw" role="switch" aria-label="Bản âm thanh"><span></span></button></div>';
      document.body.appendChild(box);
      document.getElementById('ytm-audio-sw').addEventListener('click', toggleAudioPref);
    }
    var btn = document.getElementById('ytm-audio-sw');
    btn.classList.toggle('on', !!on);
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
  }

  function readAudioPref(cb) {
    chrome.storage.local.get({ features: { pip: true, audioTrack: false } }, function (items) {
      var f = (items && items.features) || {};
      cb(f.audioTrack === true, f);
    });
  }

  function toggleAudioPref() {
    readAudioPref(function (on, f) {
      var nextShow = !on;
      var next = Object.assign({ pip: true, audioTrack: false }, f, { audioTrack: nextShow });
      chrome.storage.local.set({ features: next }, function () {
        renderAudioPref(nextShow);
        broadcastToTabs({ type: 'YTM_AUDIO_PREF_CHANGED', show: !!nextShow });
      });
    });
  }

  function renderV31Panel(state) {
    var box = document.getElementById('ytm-v30-panel');
    if (!box) {
      box = document.createElement('div');
      box.id = 'ytm-v30-panel';
      box.innerHTML = ''
        + '<div class="ytm-row">'
        + '  <div><div class="ytm-title">Đa nền tảng (v31 Universal + PiP)</div><div class="ytm-desc">Dịch, lồng tiếng &amp; PiP trên Bilibili (.com/.tv), Shadow DOM, Udemy, Vimeo, Drive, X, FB &amp; mọi web HTML5</div></div>'
        + '  <button type="button" id="ytm-uni-sw" class="ytm-sw blue" role="switch" aria-label="Đa nền tảng"><span></span></button>'
        + '</div>'
        + '<div class="ytm-v30-sub" id="ytm-domain-wrap" style="display:none">'
        + '  <div class="ytm-row">'
        + '    <div><div class="ytm-title" id="ytm-domain-name"></div><div class="ytm-desc" id="ytm-domain-desc"></div></div>'
        + '    <button type="button" id="ytm-domain-btn" class="ytm-btn"></button>'
        + '  </div>'
        + '  <div class="ytm-actions">'
        + '    <button type="button" id="ytm-force-show" class="ytm-btn green full">Hiện công cụ &amp; PiP trên tab này</button>'
        + '    <button type="button" id="ytm-force-pip" class="ytm-btn primary">Bật PiP ngay</button>'
        + '  </div>'
        + '</div>'
        + '<div class="ytm-v30-sub">'
        + '  <div class="ytm-title">Từ điển sửa phát âm (YouTube &amp; Đa nền tảng)</div>'
        + '  <div class="ytm-desc">Tự thay đổi cách đọc TTS mà vẫn giữ nguyên chữ hiển thị</div>'
        + '  <div class="ytm-pron-inputs">'
        + '    <input type="text" id="ytm-p-from" placeholder="Từ gốc (vd: API)">'
        + '    <input type="text" id="ytm-p-to" placeholder="Đọc là (vd: Ây Pi Ai)">'
        + '    <button type="button" id="ytm-p-add" class="ytm-btn primary">Thêm</button>'
        + '  </div>'
        + '  <div class="ytm-pron-list" id="ytm-p-list"></div>'
        + '</div>';
      document.body.appendChild(box);

      document.getElementById('ytm-uni-sw').addEventListener('click', function () {
        chrome.storage.local.get({ uniEnabled: true }, function (it) {
          chrome.storage.local.set({ uniEnabled: !(it.uniEnabled !== false) });
        });
      });

      document.getElementById('ytm-domain-btn').addEventListener('click', function () {
        if (!currentHost) return;
        chrome.storage.local.get({ disabledDomains: [] }, function (it) {
          var list = Array.isArray(it.disabledDomains) ? it.disabledDomains.slice() : [];
          var idx = list.indexOf(currentHost);
          if (idx >= 0) list.splice(idx, 1);
          else list.push(currentHost);
          chrome.storage.local.set({ disabledDomains: list });
        });
      });

      document.getElementById('ytm-force-show').addEventListener('click', function () {
        var btn = document.getElementById('ytm-force-show');
        btn.textContent = 'Đang kích hoạt...';
        chrome.storage.local.get({ uniEnabled: true, disabledDomains: [] }, function (it) {
          var list = Array.isArray(it.disabledDomains) ? it.disabledDomains.filter(function (d) { return d !== currentHost; }) : [];
          chrome.storage.local.set({ uniEnabled: true, disabledDomains: list }, function () {
            sendToActiveTab({ type: 'YTM_UNI_FORCE_SHOW' }, function (ok) {
              btn.textContent = ok ? 'Đã bật công cụ!' : 'Hãy tải lại trang rồi thử lại';
              setTimeout(function () { btn.textContent = 'Hiện công cụ & PiP trên tab này'; }, 1800);
            });
          });
        });
      });

      document.getElementById('ytm-force-pip').addEventListener('click', function () {
        var btn = document.getElementById('ytm-force-pip');
        sendToActiveTab({ type: 'YTM_UNI_TOGGLE_PIP' }, function (ok) {
          btn.textContent = ok ? 'Đã gửi PiP' : 'Chưa thấy video';
          setTimeout(function () { btn.textContent = 'Bật PiP ngay'; }, 1500);
        });
      });

      document.getElementById('ytm-p-add').addEventListener('click', function () {
        var fEl = document.getElementById('ytm-p-from');
        var tEl = document.getElementById('ytm-p-to');
        var from = (fEl.value || '').trim();
        var to = (tEl.value || '').trim();
        if (!from || !to) return;
        chrome.storage.local.get({ ytmPronunciationRules: [] }, function (it) {
          var rules = Array.isArray(it.ytmPronunciationRules) ? it.ytmPronunciationRules.slice() : [];
          rules.push({ matchText: from, targetText: from, targetOccurrence: 1, replacementText: to, enabled: true });
          chrome.storage.local.set({ ytmPronunciationRules: rules }, function () {
            fEl.value = ''; tEl.value = '';
          });
        });
      });
    }

    var uniSw = document.getElementById('ytm-uni-sw');
    var uniOn = state.uniEnabled !== false;
    uniSw.classList.toggle('on', uniOn);
    uniSw.setAttribute('aria-checked', uniOn ? 'true' : 'false');

    var dWrap = document.getElementById('ytm-domain-wrap');
    if (currentHost && currentHost !== 'www.youtube.com' && currentHost !== 'm.youtube.com') {
      dWrap.style.display = 'block';
      var disabled = (state.disabledDomains || []).indexOf(currentHost) >= 0;
      document.getElementById('ytm-domain-name').textContent = currentHost;
      document.getElementById('ytm-domain-desc').textContent = disabled ? 'Đang tắt trên trang này' : 'Đang bật trên trang này';
      var dBtn = document.getElementById('ytm-domain-btn');
      dBtn.textContent = disabled ? 'Bật lại' : 'Tắt trang này';
      dBtn.className = disabled ? 'ytm-btn primary' : 'ytm-btn danger';
    } else {
      dWrap.style.display = 'none';
    }

    var pList = document.getElementById('ytm-p-list');
    pList.innerHTML = '';
    var rules = Array.isArray(state.ytmPronunciationRules) ? state.ytmPronunciationRules : [];
    for (var i = 0; i < rules.length; i++) {
      (function (idx, r) {
        var row = document.createElement('div');
        row.className = 'ytm-pron-row';
        row.innerHTML = '<span><b></b> → <i></i></span><button type="button" class="ytm-pron-del">×</button>';
        row.querySelector('b').textContent = r.matchText || '';
        row.querySelector('i').textContent = r.replacementText || '';
        row.querySelector('.ytm-pron-del').addEventListener('click', function () {
          var next = rules.filter(function (_, k) { return k !== idx; });
          chrome.storage.local.set({ ytmPronunciationRules: next });
        });
        pList.appendChild(row);
      })(i, rules[i]);
    }
  }

  function refreshV31() {
    chrome.storage.local.get({ uniEnabled: true, disabledDomains: [], ytmPronunciationRules: [] }, function (items) {
      renderV31Panel(items || {});
    });
  }

  function boot() {
    readAudioPref(function (on) {
      renderAudioPref(on);
      detectCurrentHost(function () { refreshV31(); });
    });
    chrome.storage.onChanged.addListener(function (ch, area) {
      if (area !== 'local') return;
      if (ch.features) {
        var nextShow = !!(ch.features.newValue && ch.features.newValue.audioTrack === true);
        renderAudioPref(nextShow);
        broadcastToTabs({ type: 'YTM_AUDIO_PREF_CHANGED', show: !!nextShow });
      }
      if (ch.uniEnabled || ch.disabledDomains || ch.ytmPronunciationRules) {
        refreshV31();
      }
    });
  }

  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot);
})();
