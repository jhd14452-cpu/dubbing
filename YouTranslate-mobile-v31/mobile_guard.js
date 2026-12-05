/* YouTranslate mobile guard (v14)
   1) Thao tác chạm trên nút của tiện ích không lan sang trình phát YouTube.
   2) Bảng nhật ký trên màn hình, chỉ bật khi URL có ytm_debug=1. */
(function () {
  'use strict';
  if (location.hostname !== 'm.youtube.com') return;

  var DEBUG = /[?&]ytm_debug=1(&|$)/.test(location.search);
  var lines = [];

  function note(msg) {
    if (!DEBUG) return;
    lines.push(new Date().toLocaleTimeString() + ' ' + msg);
    if (lines.length > 8) lines.shift();
    var box = document.getElementById('ytm-debug-panel');
    if (!box) {
      box = document.createElement('pre');
      box.id = 'ytm-debug-panel';
      box.setAttribute('style', 'position:fixed;left:4px;top:4px;z-index:2147483647;margin:0;max-width:92vw;font:11px/1.3 monospace;color:#0f0;background:rgba(0,0,0,.8);padding:4px;pointer-events:none;white-space:pre-wrap;');
      (document.body || document.documentElement).appendChild(box);
    }
    box.textContent = lines.join('\n');
  }
  window.__ytmLog = note;
  window.addEventListener('message', function (ev) {
    if (ev.data && ev.data.type === 'YT_AUDIO_RESULT') note('âm thanh (' + ev.data.cmd + '): ' + ev.data.result);
  });

  var EVENTS = ['touchstart', 'touchend', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click'];
  function stop(e) {
    window.__ytmLastTouch = Date.now();
    if (e.type === 'click' || e.type === 'touchend') {
      note('chạm (' + e.type + '): ' + String((e.target && e.target.textContent) || '').trim().slice(0, 24));
    }
    e.stopPropagation();
  }
  function guard(el) {
    if (el.getAttribute('data-ytm-guard') === '1') return;
    el.setAttribute('data-ytm-guard', '1');
    for (var i = 0; i < EVENTS.length; i++) el.addEventListener(EVENTS[i], stop, { passive: true });
  }
  function scan() {
    var list = document.querySelectorAll('[data-youtranslate]');
    for (var i = 0; i < list.length; i++) guard(list[i]);
  }
  if (document.documentElement) {
    new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });
  }
  scan();
})();
