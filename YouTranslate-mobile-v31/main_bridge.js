/* ytmMainBridgeV23: Orion không chạy ổn world:MAIN, nên tiêm script vào trang. */
(function () {
  'use strict';
  var host = location.hostname;
  if (host !== 'www.youtube.com' && host !== 'm.youtube.com') return;
  function inject(file) {
    try {
      if (!chrome.runtime || !chrome.runtime.getURL) return;
      var src = chrome.runtime.getURL(file);
      if (document.querySelector('script[src="' + src + '"]')) return;
      var el = document.createElement('script');
      el.src = src;
      el.async = false;
      (document.documentElement || document.head).appendChild(el);
    } catch (e) {}
  }
  inject("assets/hook.js-Cf3qNSix.js");
  inject("mobile_audio.js");
})();
