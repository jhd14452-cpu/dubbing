// YouTranslate Mobile Bridge (chỉ chạy trên m.youtube.com):
// Khi URL trang đổi (điều hướng SPA), phát sự kiện "yt-navigate-finish"
// để inject.js tính lại video hiện tại và gắn lại nút điều khiển.
(() => {
  'use strict';
  let lastHref = location.href;
  let timer = null;
  const check = () => {
    timer = null;
    if (location.href === lastHref) return;
    lastHref = location.href;
    window.dispatchEvent(new CustomEvent('yt-navigate-finish'));
  };
  const schedule = () => {
    if (timer === null && location.href !== lastHref) timer = setTimeout(check, 150);
  };
  new MutationObserver(schedule).observe(document, { childList: true, subtree: true });
  setInterval(schedule, 1000);
})();
