// Asks GitHub which release is the latest so the download links never point at
// a release that does not exist yet. No cookies, no other requests.
(function () {
  var root = document.documentElement;
  fetch('https://api.github.com/repos/catundercar/dudu-app/releases/latest', {
    headers: { Accept: 'application/vnd.github+json' },
  })
    .then(function (r) {
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('status ' + r.status);
      return r.json();
    })
    .then(function (rel) {
      if (!rel) { root.dataset.release = 'none'; return; }
      root.dataset.release = 'out';
      var assets = (rel.assets || []).map(function (a) { return a.name; });
      if (assets.indexOf('dudu-android-arm64.apk') !== -1) root.dataset.apk = 'yes';
      document.querySelectorAll('.version').forEach(function (el) { el.textContent = rel.tag_name; });
      // A link such as /download/#android can point at a section that was hidden
      // until now, so the browser had nothing to scroll to on load.
      var target = location.hash && document.getElementById(location.hash.slice(1));
      if (target && window.scrollY === 0) target.scrollIntoView();
    })
    .catch(function () { /* offline or rate-limited: keep the links as they are */ });
})();
