// Picks the page language for the website and the docs. English pages send
// visitors whose browser prefers Chinese to the matching Chinese page (/zh/...
// or /docs/zh/...), unless they chose a language on this site before. Following
// a link from one language to the other remembers that choice in localStorage
// (no cookies). Chinese pages never redirect, so shared Chinese links stay Chinese.
(function () {
  var KEY = 'dudu-lang';
  function isZh(p) {
    return p === '/zh' || p.indexOf('/zh/') === 0 || p === '/docs/zh' || p.indexOf('/docs/zh/') === 0;
  }
  function zhPathFor(p) {
    if (p === '/docs' || p.indexOf('/docs/') === 0) return '/docs/zh' + (p.slice(5) || '/');
    return '/zh' + p;
  }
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
  var path = location.pathname;
  if (!isZh(path)) {
    var s = saved();
    if (s === 'zh' || (!s && prefersZh())) {
      location.replace(zhPathFor(path) + location.search + location.hash);
      return;
    }
  }
  document.addEventListener('click', function (ev) {
    var a = ev.target.closest && ev.target.closest('a[href]');
    if (!a) return;
    var url;
    try { url = new URL(a.href, location.href); } catch (e) { return; }
    if (url.host !== location.host) return;
    var toZh = isZh(url.pathname);
    if (toZh === isZh(location.pathname)) return;
    try { localStorage.setItem(KEY, toZh ? 'zh' : 'en'); } catch (e) {}
  }, true);
})();
