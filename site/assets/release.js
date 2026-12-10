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
      document.querySelectorAll('.version').forEach(function (el) { el.textContent = rel.tag_name; });
    })
    .catch(function () { /* offline or rate-limited: keep the links as they are */ });
})();
