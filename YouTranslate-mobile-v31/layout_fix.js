/* YouTranslate layout fix (v14 - Giữ nguyên 100% bố cục nút và bảng Settings của Bản 13)
   1) Đặt #yt-tr-mobile-host ngay bên trái nút Autoplay (.ytm-autonav-toggle-button-container) trong .player-controls-top.
   2) Căn chỉnh bảng Cài đặt dịch (.yd---settings-dropdown) bằng position: fixed nằm gọn trong màn hình.
   3) Xóa/ẩn mục "Bản âm thanh" (Audio track) trong menu Cài đặt của YouTube nếu video KHÔNG có bản âm thanh Tiếng Việt (data-ytm-vi-audio !== '1'). */
(function () {
  'use strict';
  if (location.hostname !== 'm.youtube.com') return;
  var HOST_ID = 'yt-tr-mobile-host';
  var GAP = 8;
  var timer = null;
  var lastState = '';

  function note(s) {
    if (s === lastState) return;
    lastState = s;
    if (typeof window.__ytmLog === 'function') window.__ytmLog('bố cục: ' + s);
  }

  function visibleRect(el) {
    if (!el) return null;
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    var cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') return null;
    return r;
  }

  function findAutoplayOrRef(host) {
    var selectors = [
      '.player-controls-top .ytm-autonav-toggle-button-container',
      '#player-control-overlay .ytm-autonav-toggle-button-container',
      '.ytm-autonav-toggle-button-container',
      '.player-controls-top .ytm-closed-captioning-button',
      '.player-controls-top button'
    ];
    for (var i = 0; i < selectors.length; i++) {
      var list = document.querySelectorAll(selectors[i]);
      for (var j = 0; j < list.length; j++) {
        var el = list[j];
        if (host && host.contains(el)) continue;
        if (el.closest('[data-youtranslate]')) continue;
        return el;
      }
    }
    return null;
  }

  // Xóa/ẩn dứt điểm mục "Bản âm thanh" trên menu YouTube Mobile khi đang tích ẩn
  function filterYouTubeAudioTrackMenu() {
    try {
      if (document.documentElement && document.documentElement.getAttribute('data-ytm-show-audio') === '1') {
        var shown = document.querySelectorAll('[data-ytm-hidden-audio]');
        for (var h = 0; h < shown.length; h++) {
          shown[h].style.removeProperty('display');
          shown[h].style.removeProperty('visibility');
          shown[h].style.removeProperty('pointer-events');
          shown[h].removeAttribute('data-ytm-hidden-audio');
          shown[h].removeAttribute('aria-hidden');
        }
        return;
      } /*ytmShowAudioV29*/
      var items = document.querySelectorAll('ytm-menu-item, .ytm-menu-item, .bottom-sheet-media-menu-item, ytm-custom-control, .yt-spec-list-item-view-model, [role="menuitem"], [role="menuitemradio"], ytm-bottom-sheet-renderer li, ytm-bottom-sheet-renderer button, .menu-item-button');
      for (var i = 0; i < items.length; i++) {
        var el = items[i];
        if (el.closest && el.closest('[data-youtranslate]')) continue;
        var txt = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length > 140) continue;
        if (/(bản\s*âm\s*thanh|audio\s*track|âm\s*thanh\s*gốc|audio\s*language|pista\s*de\s*audio|piste\s*audio|tonspur|음성\s*트랙|音轨|音声トラック)/i.test(txt)) {
          var row = el.closest('ytm-menu-item, .ytm-menu-item, .bottom-sheet-media-menu-item, ytm-custom-control, .yt-spec-list-item-view-model, [role="menuitem"], [role="menuitemradio"], li') || el;
          if (row && row.tagName !== 'BODY' && row.tagName !== 'HTML') {
            row.style.setProperty('display', 'none', 'important');
            row.style.setProperty('visibility', 'hidden', 'important');
            row.style.setProperty('pointer-events', 'none', 'important');
            row.setAttribute('data-ytm-hidden-audio', '1');
            row.setAttribute('aria-hidden', 'true');
          }
        }
      }
    } catch (e) {}
  }

  function isBottomSheetOpen() {
    var sheets = document.querySelectorAll('ytm-bottom-sheet-renderer, .bottom-sheet-media-menu-item, .ytm-menu-item, dialog[open], [role="dialog"]');
    for (var i = 0; i < sheets.length; i++) {
      var el = sheets[i];
      if (el.classList && el.classList.contains('yd---settings-dropdown')) continue;
      if (el.classList && el.classList.contains('yd---toast-overlay') && !el.classList.contains('yd---toast-overlay--show')) continue;
      var r = visibleRect(el);
      if (r && r.height > 80) return true;
    }
    return false;
  }

  function obstacles(cb, host) {
    var out = [];
    var els = cb.querySelectorAll('.ytm-autonav-toggle-button-container, .ytm-closed-captioning-button, button, [role="button"], [role="switch"], a, input');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (host.contains(el) || el.closest('[data-youtranslate]')) continue;
      var r = visibleRect(el);
      if (r) out.push(r);
    }
    return out;
  }

  function overlaps(a, b) {
    return a.left < b.right + 2 && a.right > b.left - 2 && a.top < b.bottom && a.bottom > b.top;
  }

  function insideBox(a, cb) {
    var c = cb.getBoundingClientRect();
    var l = c.left + cb.clientLeft, t = c.top + cb.clientTop;
    return a.left >= l - 2 && a.right <= l + cb.clientWidth + 2 && a.top >= t - 4 && a.bottom <= t + cb.clientHeight + 4;
  }

  function place(host, cb, ref, side, scale) {
    var rr = ref.getBoundingClientRect();
    var c = cb.getBoundingClientRect();
    var l = c.left + cb.clientLeft, t = c.top + cb.clientTop;
    host.style.top = Math.round(rr.top - t) + 'px';
    host.style.height = Math.round(rr.height) + 'px';
    host.style.bottom = 'auto';
    host.style.left = 'auto';
    host.style.right = 'auto';
    if (side === 'left') {
      host.style.right = Math.round(l + cb.clientWidth - rr.left + GAP) + 'px';
      host.style.transformOrigin = 'right center';
    } else {
      host.style.left = Math.round(rr.right - l + GAP) + 'px';
      host.style.transformOrigin = 'left center';
    }
    host.style.transform = scale === 1 ? '' : 'scale(' + scale + ')';
  }

  // Giữ nguyên hàm căn chỉnh bảng Cài đặt dịch (.yd---settings-dropdown) của Bản 13
  function fixSettingsDropdown(host) {
    var dd = document.querySelector('.yd---settings-dropdown');
    if (!dd) return;
    var btn = host.querySelector('.yd---button-settings') || host.querySelector('.yd---button-group') || host;
    var br = btn.getBoundingClientRect();
    var vw = Math.max(document.documentElement.clientWidth || 0, window.innerWidth || 0);
    var vh = Math.max(document.documentElement.clientHeight || 0, window.innerHeight || 0);
    var width = Math.min(300, vw - 20);
    var left = Math.round(br.left + br.width / 2 - width / 2);
    if (left < 10) left = 10;
    if (left + width > vw - 10) left = Math.max(10, vw - 10 - width);
    var top = Math.round(br.bottom + 8);
    if (top < 48) top = 48;

    dd.style.setProperty('position', 'fixed', 'important');
    dd.style.setProperty('width', width + 'px', 'important');
    dd.style.setProperty('max-width', (vw - 20) + 'px', 'important');
    dd.style.setProperty('left', left + 'px', 'important');
    dd.style.setProperty('right', 'auto', 'important');
    dd.style.setProperty('top', top + 'px', 'important');
    dd.style.setProperty('bottom', 'auto', 'important');
    dd.style.setProperty('max-height', Math.max(220, vh - top - 16) + 'px', 'important');
    dd.style.setProperty('overflow-y', 'auto', 'important');
    dd.style.setProperty('transform', 'none', 'important');
    dd.style.setProperty('z-index', '2147483647', 'important');
  }

  function fix() {
    timer = null;
    try {
      filterYouTubeAudioTrackMenu();
      var host = document.getElementById(HOST_ID);
      if (!host) return;

      var anchor = host.querySelector('[data-yt-tr-anchor]');
      var stray = document.querySelectorAll('[data-youtranslate]');
      for (var s = 0; s < stray.length; s++) {
        if (!host.contains(stray[s])) {
          if (anchor) host.insertBefore(stray[s], anchor);
          else host.appendChild(stray[s]);
        }
      }
      var inHost = host.querySelectorAll('[data-youtranslate]');
      for (var d = 1; d < inHost.length; d++) {
        inHost[d].remove();
      }

      var ref = findAutoplayOrRef(host);
      var topBar = ref ? ref.parentElement : document.querySelector('.player-controls-top');
      if (topBar && host.parentElement !== topBar) {
        if (ref && ref.parentElement === topBar) {
          topBar.insertBefore(host, ref);
        } else {
          topBar.insertBefore(host, topBar.firstChild);
        }
      }

      if (!topBar || host.parentElement === document.body || isBottomSheetOpen()) {
        host.style.display = 'none';
        return;
      }

      ref = (host.nextElementSibling && !host.nextElementSibling.hasAttribute('data-youtranslate'))
        ? host.nextElementSibling
        : findAutoplayOrRef(host);

      var refRect = visibleRect(ref);
      var recentlyTouched = (Date.now() - (window.__ytmLastTouch || 0)) < 2500;
      var dropdownOpen = !!host.querySelector('.yd---settings-dropdown');
      if (!ref || !refRect) {
        if (!recentlyTouched && !dropdownOpen) {
          host.style.display = 'none';
        } else if (dropdownOpen) {
          fixSettingsDropdown(host);
        }
        return;
      }

      host.style.position = 'absolute';
      host.style.display = 'flex';
      host.style.alignItems = 'center';
      host.style.zIndex = '3';
      host.style.pointerEvents = 'none';
      var conts = host.querySelectorAll('[data-youtranslate]');
      for (var k = 0; k < conts.length; k++) {
        conts[k].style.pointerEvents = 'auto';
        conts[k].style.zIndex = '3';
        conts[k].style.marginRight = '0px';
      }

      var cb = host.offsetParent || host.parentElement;
      var obs = obstacles(cb, host);
      var tries = [
        ['left', 1],
        ['left', 0.9],
        ['left', 0.8],
        ['left', 0.72],
        ['left', 0.64],
        ['right', 1],
        ['right', 0.85],
        ['right', 0.72]
      ];
      var placed = false;
      for (var i = 0; i < tries.length; i++) {
        place(host, cb, ref, tries[i][0], tries[i][1]);
        var r = visibleRect(host);
        var clash = false;
        if (r) {
          for (var j = 0; j < obs.length; j++) {
            if (overlaps(r, obs[j])) { clash = true; break; }
          }
        }
        if (r && insideBox(r, cb) && !clash) {
          note((tries[i][0] === 'left' ? 'bên trái' : 'bên phải') + ' Autoplay, tỉ lệ ' + tries[i][1]);
          placed = true;
          break;
        }
      }
      if (!placed) {
        place(host, cb, ref, 'left', 0.75);
        note('dự phòng bên trái Autoplay tỉ lệ 0.75');
      }
      fixSettingsDropdown(host);
    } catch (e) {}
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(fix, 60);
  }
  if (document.documentElement) {
    new MutationObserver(schedule).observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'aria-hidden', 'hidden']
    });
  }
  window.addEventListener('resize', schedule);
  window.addEventListener('orientationchange', schedule);
  setInterval(schedule, 500);
  schedule();
})();
