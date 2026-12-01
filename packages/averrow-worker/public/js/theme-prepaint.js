/* theme-prepaint.js: pre-paint theme load for Worker-rendered pages (loaded blocking in <head>, before first paint).
 * External on purpose: the site CSP has no 'unsafe-inline' in script-src (see
 * AVERROW_UI_STANDARD.md, "No inline scripts"). Served from public/js/ by the
 * Static Assets binding. */
  // Pre-paint theme load — avoids a flash from the dark default to a
  // saved-light preference. Three modes match the back-end sidebar:
  //   auto  -> follow OS prefers-color-scheme
  //   dark  -> forced dark
  //   light -> forced light
  // Runs before <body> so the data-theme attribute lands before paint.
  (function(){
    try {
      var saved = localStorage.getItem('averrow-theme');
      var resolved = 'dark';
      if (saved === 'light' || saved === 'dark') {
        resolved = saved;
      } else if (saved === 'auto' || saved === null) {
        var prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
        resolved = prefersLight ? 'light' : 'dark';
      }
      document.documentElement.setAttribute('data-theme', resolved);
    } catch (e) {}
  })();
