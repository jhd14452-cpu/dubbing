/* Desktop: khi mục Bản âm thanh đang ẩn, giữ bản gốc. */
(function () {
  'use strict';
  if (window.__ytmAudioLock) return;
  window.__ytmAudioLock = 1;
  if (location.hostname !== 'www.youtube.com') return;
  function allow() {
    try { return localStorage.getItem('ytm-show-audio') === '1'; } catch (e) { return false; }
  }
  function originalTrack(list) {
    for (var i = 0; i < list.length; i++) {
      var t = list[i] || {};
      var name = String(t.displayName || t.name || t.id || '');
      if (t.audioIsDefault || /original|gốc/i.test(name)) return t;
    }
    return list[0];
  }
  function tick() {
    if (allow()) return;
    var p = document.getElementById('movie_player');
    if (!p || typeof p.getAvailableAudioTracks !== 'function' || typeof p.setAudioTrack !== 'function') return;
    var list = [];
    try { list = p.getAvailableAudioTracks() || []; } catch (e) { return; }
    if (list.length < 2) return;
    var cur = null;
    try { cur = typeof p.getAudioTrack === 'function' ? p.getAudioTrack() : null; } catch (e) {}
    var want = originalTrack(list);
    if (!want) return;
    var curId = cur && (cur.id || cur.audioTrackId || '');
    var wantId = want.id || want.audioTrackId || '';
    if (curId && wantId && curId === wantId) return;
    try { p.setAudioTrack(want); } catch (e) {}
  }
  setInterval(tick, 1000);
})();
