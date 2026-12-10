// Picks the page language. English pages send visitors whose browser prefers
// Chinese to the matching /zh/ page, unless they chose a language on this site
// before. Clicking a language link remembers the choice in localStorage
// (no cookies). Chinese pages never redirect, so shared /zh/ links stay Chinese.
(function () {
  var KEY = 'dudu-lang';
  var path = location.pathname;
  var onZh = path === '/zh' || path.indexOf('/zh/') === 0;
  function saved() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function prefersZh() {
    var langs = navigator.languages || [navigator.language || ''];
    for (var i = 0; i < langs.length; i++) {
      var l = String(langs[i]).toLowerCase();
      if (l.indexOf('zh') === 0) return true;
      if (l.indexOf('en') === 0) return false;
    }
    return false;
  }
  if (!onZh) {
    var s = saved();
    if (s === 'zh' || (!s && prefersZh())) {
      location.replace('/zh' + path + location.search + location.hash);
      return;
    }
  }
  document.addEventListener('click', function (ev) {
    var a = ev.target.closest && ev.target.closest('a[hreflang]');
    if (!a) return;
    try { localStorage.setItem(KEY, a.getAttribute('hreflang').indexOf('zh') === 0 ? 'zh' : 'en'); } catch (e) {}
  });
})();
