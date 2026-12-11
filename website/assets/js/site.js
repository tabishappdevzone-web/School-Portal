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
  var head = document.querySelector('.site-head');
  var onScroll = function () { if (head) head.classList.toggle('scrolled', window.scrollY > 8); };
  window.addEventListener('scroll', onScroll, { passive: true }); onScroll();
})();
