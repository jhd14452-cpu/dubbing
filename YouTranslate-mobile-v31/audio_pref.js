/* YouTranslate: ẩn & vô hiệu hóa dứt điểm mục Bản âm thanh trên giao diện điện thoại (Quetta / m.youtube.com). */
(function () {
  'use strict';
  if (window.__ytmAudioPrefLoaded) return;
  window.__ytmAudioPrefLoaded = true;

  var show = false;
  try { show = localStorage.getItem('ytm-show-audio') === '1'; } catch (e) {}

  var AUDIO_REGEX = /(bản\s*âm\s*thanh|audio\s*track|âm\s*thanh\s*gốc|audio\s*language|pista\s*de\s*audio|piste\s*audio|tonspur|음성\s*트랙|音轨|音声トラック)/i;

  function injectStyle() {
    if (document.getElementById('ytm-audio-hide-css')) return;
    var st = document.createElement('style');
    st.id = 'ytm-audio-hide-css';
    st.textContent = [
      'html:not([data-ytm-show-audio="1"]) [data-ytm-hidden-audio="1"],',
      'html:not([data-ytm-show-audio="1"]) [aria-label*="Bản âm thanh" i],',
      'html:not([data-ytm-show-audio="1"]) [aria-label*="Audio track" i],',
      'html:not([data-ytm-show-audio="1"]) [aria-label*="Audio language" i] {',
      '  display: none !important;',
      '  visibility: hidden !important;',
      '  opacity: 0 !important;',
      '  height: 0 !important;',
      '  max-height: 0 !important;',
      '  min-height: 0 !important;',
      '  padding: 0 !important;',
      '  margin: 0 !important;',
      '  overflow: hidden !important;',
      '  pointer-events: none !important;',
      '}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(st);
  }

  function applyAttr() {
    try {
      injectStyle();
      if (document.documentElement) {
        document.documentElement.setAttribute('data-ytm-show-audio', show ? '1' : '0');
      }
      window.postMessage({ type: 'YTM_SYNC_SHOW_AUDIO', show: !!show }, '*');
    } catch (e) {}
  }

  function remember(next) {
    show = !!next;
    try { localStorage.setItem('ytm-show-audio', show ? '1' : '0'); } catch (e) {}
    applyAttr();
  }

  function isAudioMenuText(txt) {
    if (!txt) return false;
    var clean = String(txt).replace(/\s+/g, ' ').trim();
    if (!clean || clean.length > 140) return false;
    return AUDIO_REGEX.test(clean);
  }

  function findMenuItemContainer(el) {
    if (!el || !el.closest) return el;
    return el.closest(
      'ytm-menu-item, .ytm-menu-item, .bottom-sheet-media-menu-item, ytm-custom-control, .ytp-menuitem, .yt-spec-list-item-view-model, [role="menuitem"], [role="menuitemradio"], ytm-bottom-sheet-renderer li, ytm-bottom-sheet-renderer button'
    ) || el;
  }

  function hideNode(row) {
    if (!row || row.tagName === 'BODY' || row.tagName === 'HTML' || row.id === 'movie_player') return;
    if (row.closest && row.closest('[data-youtranslate]')) return;
    row.setAttribute('data-ytm-hidden-audio', '1');
    row.setAttribute('aria-hidden', 'true');
    row.style.setProperty('display', 'none', 'important');
    row.style.setProperty('visibility', 'hidden', 'important');
    row.style.setProperty('pointer-events', 'none', 'important');
  }

  function restoreNodes() {
    var hidden = document.querySelectorAll('[data-ytm-hidden-audio="1"]');
    for (var i = 0; i < hidden.length; i++) {
      var el = hidden[i];
      el.removeAttribute('data-ytm-hidden-audio');
      el.removeAttribute('aria-hidden');
      el.style.removeProperty('display');
      el.style.removeProperty('visibility');
      el.style.removeProperty('pointer-events');
    }
  }

  function sweepRoot(root) {
    if (!root || !root.querySelectorAll) return;
    if (show) {
      restoreNodes();
      return;
    }
    var candidates = root.querySelectorAll(
      'ytm-menu-item, .ytm-menu-item, .bottom-sheet-media-menu-item, ytm-custom-control, .ytp-menuitem, .yt-spec-list-item-view-model, [role="menuitem"], [role="menuitemradio"], ytm-bottom-sheet-renderer li, ytm-bottom-sheet-renderer button, .menu-item-button, .ytp-menuitem-label, .menu-item-title'
    );
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      var txt = el.innerText || el.textContent || el.getAttribute('aria-label') || '';
      if (isAudioMenuText(txt)) {
        hideNode(findMenuItemContainer(el));
      }
    }
    // Quét cả Shadow DOM nếu Quetta/Polymer dùng shadowRoot
    var all = root.querySelectorAll('*');
    for (var j = 0; j < all.length; j++) {
      if (all[j].shadowRoot) {
        sweepRoot(all[j].shadowRoot);
      }
    }
  }

  function sweep() {
    applyAttr();
    sweepRoot(document);
  }

  // Chặn tuyệt đối thao tác chạm/click vào mục Bản âm thanh nếu người dùng chạm đúng lúc menu đang mở
  function blockAudioInteraction(ev) {
    if (show) return;
    var target = ev.target;
    if (!target || !target.closest) return;
    if (target.closest('[data-youtranslate]')) return;
    var row = findMenuItemContainer(target);
    if (!row) return;
    var txt = row.innerText || row.textContent || row.getAttribute('aria-label') || '';
    if (row.getAttribute('data-ytm-hidden-audio') === '1' || isAudioMenuText(txt)) {
      hideNode(row);
      ev.stopImmediatePropagation();
      ev.stopPropagation();
      if (ev.cancelable) ev.preventDefault();
    }
  }

  ['touchstart', 'touchend', 'pointerdown', 'pointerup', 'mousedown', 'click'].forEach(function (evtName) {
    document.addEventListener(evtName, blockAudioInteraction, true);
  });

  applyAttr();

  function pull(reloadOnChange) {
    try {
      chrome.storage.local.get({ features: { pip: true, audioTrack: false } }, function (items) {
        var next = !!(items && items.features && items.features.audioTrack === true);
        var changed = next !== show;
        remember(next);
        sweep();
        if (reloadOnChange && changed && location.hostname === 'm.youtube.com' && location.pathname.indexOf('/watch') === 0) {
          location.reload();
        }
      });
    } catch (e) {
      sweep();
    }
  }

  pull(false);

  try {
    chrome.storage.onChanged.addListener(function (ch, area) {
      if (area !== 'local' || !ch.features) return;
      var next = !!(ch.features.newValue && ch.features.newValue.audioTrack === true);
      var changed = next !== show;
      remember(next);
      sweep();
      if (changed && location.hostname === 'm.youtube.com' && location.pathname.indexOf('/watch') === 0) {
        location.reload();
      }
    });
  } catch (e) {}

  try {
    if (chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener(function (msg) {
        if (msg && msg.type === 'YTM_AUDIO_PREF_CHANGED') {
          var next = !!msg.show;
          var changed = next !== show;
          remember(next);
          sweep();
          if (changed && location.hostname === 'm.youtube.com' && location.pathname.indexOf('/watch') === 0) {
            location.reload();
          }
        }
      });
    }
  } catch (e) {}

  if (document.documentElement) {
    new MutationObserver(function () {
      sweep();
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'aria-hidden', 'hidden', 'class'] });
  }
  document.addEventListener('DOMContentLoaded', sweep);
  setInterval(sweep, 350);
})();
