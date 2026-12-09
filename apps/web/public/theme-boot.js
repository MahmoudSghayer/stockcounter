/* global window, document */
// Runs BEFORE first paint (classic blocking script in <head>): applies the saved theme and language
// direction so there is no light flash in dark mode and no LTR flash in Hebrew.
// It is an external file on purpose: the server's Content-Security-Policy (script-src 'self') forbids inline scripts.
(function () {
  try {
    var theme = localStorage.getItem('sc.theme');
    var dark =
      theme === 'dark' ||
      ((theme === null || theme === 'system') && window.matchMedia('(prefers-color-scheme: dark)').matches);
    if (dark) document.documentElement.classList.add('dark');
    if (localStorage.getItem('sc.locale') === 'en') {
      document.documentElement.lang = 'en';
      document.documentElement.dir = 'ltr';
    }
  } catch {
    // storage unavailable: the app applies its defaults once React starts
  }
})();
