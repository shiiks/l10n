// Runs before first paint (classic script, render-blocking on purpose): apply the saved theme and text scale
// so the page never flashes the wrong colours.
(function () {
  try {
    var saved = JSON.parse(localStorage.getItem('l10n.v2') || '{}');
    var ui = saved.ui || {};
    var dark = ui.theme === 'dark' || ((ui.theme || 'auto') === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
    var root = document.documentElement;
    root.dataset.theme = dark ? 'dark' : 'light';
    if (ui.contrast === 'high') root.dataset.contrast = 'high';
    if (ui.motion === 'reduced') root.dataset.motion = 'reduced';
    if (ui.textScale) root.style.setProperty('--scale', String(ui.textScale));
  } catch (e) {
    document.documentElement.dataset.theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
})();
