if (/^#invite=[\w-]{43}$/.test(location.hash)) {
  location.replace(`/app${location.hash}`);
} else {
  const themes = ['system', 'light', 'dark'];
  const labels = { system: 'sistema', light: 'claro', dark: 'escuro' };
  const button = document.getElementById('theme');
  let theme = 'system';
  try { theme = localStorage.getItem('landing-theme') ?? theme; } catch { /* optional preference */ }
  if (!themes.includes(theme)) theme = 'system';
  function render() {
    document.documentElement.dataset.theme = theme;
    button.textContent = `Tema: ${labels[theme]}`;
  }
  button.addEventListener('click', () => {
    theme = themes[(themes.indexOf(theme) + 1) % themes.length];
    try { localStorage.setItem('landing-theme', theme); } catch { /* optional preference */ }
    render();
  });
  render();
  button.hidden = false;
}
