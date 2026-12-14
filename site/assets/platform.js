// Tells the page which device it is on, so the home page can offer the download
// that fits it: the Mac app, the Windows app, the iPhone and iPad beta, the
// Android APK, or the download page for anything else. Reads the user agent
// only; nothing is stored or sent. Without JavaScript the page offers the Mac app.
(function () {
  var nav = navigator, ua = nav.userAgent || '';
  var platform = (nav.userAgentData && nav.userAgentData.platform) || nav.platform || '';
  var os = 'other';
  // iPadOS Safari reports itself as a Mac; a touch screen gives it away.
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1)) os = 'ios';
  else if (/Android/i.test(ua)) os = 'android';
  else if (/^Win/i.test(platform) || /Windows/.test(ua)) os = 'windows';
  else if (/^Mac/i.test(platform) || /Macintosh/.test(ua)) os = 'mac';
  document.documentElement.dataset.os = os;
})();
