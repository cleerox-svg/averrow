/* site-shell.js: theme cycle, nav, reveal and mobile menu for wrapPage() pages (privacy, terms, status, incidents).
 * External on purpose: the site CSP has no 'unsafe-inline' in script-src (see
 * AVERROW_UI_STANDARD.md, "No inline scripts"). Served from public/js/ by the
 * Static Assets binding. */
// Theme cycle: matches the back-end sidebar — auto -> dark -> light -> auto.
// Stored preference can be 'auto' | 'dark' | 'light' | null (treated as auto).
// When the preference is 'auto', data-theme still resolves to dark/light so
// CSS works, but the button shows the laptop icon to signal OS-follow mode.
var THEME_ICONS = {
  auto:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/></svg>',
  dark:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
  light: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="M4.93 4.93l1.41 1.41"/><path d="M17.66 17.66l1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="M4.93 19.07l1.41-1.41"/><path d="M17.66 6.34l1.41-1.41"/></svg>'
};

function getSavedTheme() {
  try {
    var saved = localStorage.getItem('averrow-theme');
    if (saved === 'auto' || saved === 'dark' || saved === 'light') return saved;
  } catch (e) {}
  return 'auto';
}

function resolveTheme(mode) {
  if (mode === 'dark' || mode === 'light') return mode;
  var prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
  return prefersLight ? 'light' : 'dark';
}

function paintThemeIcon(mode) {
  var icon = document.getElementById('theme-icon');
  if (icon) icon.innerHTML = THEME_ICONS[mode] || THEME_ICONS.auto;
  var btn = icon && icon.parentElement;
  if (btn) {
    btn.setAttribute('aria-label',
      mode === 'auto'  ? 'Theme: auto (follows OS) — click for dark' :
      mode === 'dark'  ? 'Theme: dark — click for light' :
                         'Theme: light — click for auto');
  }
}

function cycleTheme() {
  var current = getSavedTheme();
  var next = current === 'auto' ? 'dark' : current === 'dark' ? 'light' : 'auto';
  try { localStorage.setItem('averrow-theme', next); } catch (e) {}
  document.documentElement.setAttribute('data-theme', resolveTheme(next));
  paintThemeIcon(next);
}

// Backwards-compat alias for any inline onclick still calling toggleTheme.
function toggleTheme() { cycleTheme(); }

// Initial paint of the theme icon based on saved preference.
// Pre-paint script already set data-theme; this just syncs the button.
(function(){
  paintThemeIcon(getSavedTheme());
})();

// Re-resolve when OS theme flips while in auto mode (no localStorage write).
if (window.matchMedia) {
  var mq = window.matchMedia('(prefers-color-scheme: light)');
  var listener = function() {
    if (getSavedTheme() === 'auto') {
      document.documentElement.setAttribute('data-theme', resolveTheme('auto'));
    }
  };
  if (mq.addEventListener) mq.addEventListener('change', listener);
  else if (mq.addListener) mq.addListener(listener);
}

// Active-link detection — mirror of sidebar's NavLink active styling.
// Runs once on load; nav is server-rendered so there's no flash.
(function() {
  var path = location.pathname.replace(/\/$/, '') || '/';
  function pathMatches(linkPath) {
    if (linkPath === path) return true;
    // Sub-pages activate their parent: /blog/<slug>, /security#anchor, etc.
    if (linkPath !== '/' && path.indexOf(linkPath + '/') === 0) return true;
    return false;
  }
  document.querySelectorAll('.nav-link, .mobile-link').forEach(function(el) {
    var linkPath = el.getAttribute('data-path');
    if (linkPath && pathMatches(linkPath)) el.classList.add('is-active');
  });
})();

// Smooth scroll for anchor links
document.querySelectorAll('a[href^="#"]').forEach(a => {
  a.addEventListener('click', e => {
    const target = document.querySelector(a.getAttribute('href'));
    if (target) {
      e.preventDefault();
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });
});

// Scroll animations — .reveal class. Skip entirely under reduced-motion.
var prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

if (!prefersReducedMotion && 'IntersectionObserver' in window) {
  const revealObserver = new IntersectionObserver((entries) => {
    entries.forEach(e => {
      if (e.isIntersecting) {
        e.target.classList.add('revealed');
        revealObserver.unobserve(e.target);
      }
    });
  }, { threshold: 0.1 });
  document.querySelectorAll('.reveal').forEach(el => revealObserver.observe(el));

  // Legacy inline observer for cards without .reveal — only flip cards to
  // hidden when JS + IO + motion are all available. CSS-default is visible.
  const cardObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        entry.target.style.opacity = '1';
        entry.target.style.transform = 'translateY(0)';
      }
    });
  }, { threshold: 0.1, rootMargin: '0px 0px -60px 0px' });

  document.querySelectorAll('.platform-card, .feature-row, .price-card, .fact-card').forEach(el => {
    if (!el.classList.contains('reveal')) {
      el.style.opacity = '0';
      el.style.transform = 'translateY(24px)';
      el.style.transition = 'opacity 0.6s ease, transform 0.6s ease, background 0.3s, border 0.3s, box-shadow 0.3s';
      cardObserver.observe(el);
    }
  });
} else {
  // Reduced motion or no IO: make sure .reveal targets are immediately visible.
  document.querySelectorAll('.reveal').forEach(el => el.classList.add('revealed'));
}

// Nav scroll — stronger blur on scroll
const nav = document.querySelector('.nav');
window.addEventListener('scroll', () => {
  if (window.scrollY > 20) {
    nav && nav.classList.add('nav-scrolled');
  } else {
    nav && nav.classList.remove('nav-scrolled');
  }
}, { passive: true });

// Mobile menu — also reflects open state on the hamburger and the menu
// itself via aria-expanded / aria-hidden for assistive tech.
function toggleMobileMenu() {
  var menu = document.getElementById('mobileMenu');
  if (!menu) return;
  var open = menu.classList.toggle('open');
  menu.setAttribute('aria-hidden', open ? 'false' : 'true');
  var btn = document.querySelector('.nav-hamburger');
  if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

// Delegated click handlers for the nav buttons (replaces inline onclick="…").
document.addEventListener('click', function (e) {
  var t = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
  if (!t) return;
  var a = t.getAttribute('data-action');
  if (a === 'toggle-mobile-menu') toggleMobileMenu();
  else if (a === 'cycle-theme') cycleTheme();
});
