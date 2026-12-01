/* not-found.js: theme toggle + mobile menu for the Worker's branded 404 page.
 * External on purpose: the site CSP has no 'unsafe-inline' in script-src (see
 * AVERROW_UI_STANDARD.md, "No inline scripts"). Served from public/js/ by the
 * Static Assets binding. */
// Theme: same 'averrow-theme' key as the other Worker pages (the pre-paint
// script in <head> resolves it before first paint, dark by default).
function paintThemeIcon() {
  var icon = document.getElementById('theme-icon');
  if (icon) icon.textContent = document.documentElement.getAttribute('data-theme') === 'light' ? '\u2600' : '\u263E';
}
function toggleTheme() {
  var html = document.documentElement;
  var next = html.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
  html.setAttribute('data-theme', next);
  try { localStorage.setItem('averrow-theme', next); } catch (e) {}
  paintThemeIcon();
}
paintThemeIcon();

// Mobile menu
function toggleMobileMenu() {
  const menu = document.getElementById('mobileMenu');
  if (menu) menu.classList.toggle('open');
}

// Delegated click handlers (replaces inline onclick="…").
document.addEventListener('click', function (e) {
  var t = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
  if (!t) return;
  var a = t.getAttribute('data-action');
  if (a === 'toggle-mobile-menu') toggleMobileMenu();
  else if (a === 'toggle-theme') toggleTheme();
});
