// Fills the contact details from config.js, the mobile menu and the sticky header shadow.
(function () {
  var c = window.CAMPUSFLOW || {};
  var demoText = 'Assalam o Alaikum, I would like a demo of CampusFlow for our school.';
  var wa = c.whatsapp ? 'https://wa.me/' + c.whatsapp + '?text=' + encodeURIComponent(demoText) : '#contact';
  var phoneHref = c.phone && c.phone.indexOf('[') !== 0 ? 'tel:' + c.phone.replace(/[^\d+]/g, '') : '#contact';
  var mailHref = c.email && c.email.indexOf('[') !== 0 ? 'mailto:' + c.email + '?subject=' + encodeURIComponent('CampusFlow demo') : '#contact';

  document.querySelectorAll('[data-fill]').forEach(function (el) {
    var v = c[el.getAttribute('data-fill')];
    if (v) el.textContent = v;
  });
  document.querySelectorAll('[data-href="whatsapp"]').forEach(function (a) {
    a.href = wa;
    if (c.whatsapp) { a.target = '_blank'; a.rel = 'noopener'; }
  });
  document.querySelectorAll('[data-href="phone"]').forEach(function (a) { a.href = phoneHref; });
  document.querySelectorAll('[data-href="email"]').forEach(function (a) { a.href = mailHref; });
  if (c.portalUrl) document.querySelectorAll('[data-portal]').forEach(function (a) { a.href = c.portalUrl; a.hidden = false; });
  document.querySelectorAll('[data-year]').forEach(function (el) { el.textContent = new Date().getFullYear(); });

  var btn = document.querySelector('.menu-btn'), nav = document.getElementById('nav');
  if (btn && nav) {
    btn.addEventListener('click', function () {
      var open = nav.classList.toggle('open');
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    nav.addEventListener('click', function (e) {
      if (e.target.tagName === 'A') { nav.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); }
    });
  }
  // Day / dark mode toggle (theme.js already applied the starting theme).
  var root = document.documentElement, meta = document.querySelector('meta[name="theme-color"]');
  var themeBtn = document.querySelector('.theme-btn');
  var applyTheme = function (t, save) {
    root.setAttribute('data-theme', t);
    if (meta) meta.setAttribute('content', t === 'dark' ? '#0A1424' : '#00A693');
    if (themeBtn) themeBtn.setAttribute('aria-label', t === 'dark' ? 'Switch to day mode' : 'Switch to dark mode');
    if (save) { try { localStorage.setItem('cf-theme', t); } catch (e) {} }
  };
  applyTheme(root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light', false);
  if (themeBtn) themeBtn.addEventListener('click', function () {
    applyTheme(root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark', true);
  });
  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    var follow = function (e) { var saved = null; try { saved = localStorage.getItem('cf-theme'); } catch (x) {} if (!saved) applyTheme(e.matches ? 'dark' : 'light', false); };
    if (mq.addEventListener) mq.addEventListener('change', follow); else if (mq.addListener) mq.addListener(follow);
  }

  var head = document.querySelector('.site-head');
  var onScroll = function () { if (head) head.classList.toggle('scrolled', window.scrollY > 8); };
  window.addEventListener('scroll', onScroll, { passive: true }); onScroll();

  // Gentle fade-up for content below the first screen (content above it never hides).
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if ('IntersectionObserver' in window && !reduce) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (!e.isIntersecting) return;
        var el = e.target; io.unobserve(el); el.classList.add('in');
        // Once shown, drop the reveal classes so hover and theme transitions run at their own speed.
        setTimeout(function () { el.classList.remove('reveal', 'in'); el.style.transitionDelay = ''; }, 1100);
      });
    }, { rootMargin: '0px 0px -8% 0px' });
    var groups = document.querySelectorAll('.section-head, .grid, .show, .app-band, .included, .urdu-card, .timeline, .faq, .contact, .legal h2');
    groups.forEach(function (g) {
      var items = g.classList.contains('grid') || g.classList.contains('timeline') ? g.children : [g];
      Array.prototype.forEach.call(items, function (el, i) {
        if (el.getBoundingClientRect().top < window.innerHeight) return;
        el.classList.add('reveal');
        el.style.transitionDelay = Math.min(i % 4, 3) * 80 + 'ms';
        io.observe(el);
      });
    });
  }
})();
