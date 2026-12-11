// Runs in <head> before the page paints, so there is no light/dark flash.
// Saved choice wins; otherwise the phone or computer setting is followed.
(function () {
  var t = null;
  try { t = localStorage.getItem('cf-theme'); } catch (e) {}
  if (t !== 'light' && t !== 'dark') t = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
})();
