(() => {
  const status = document.getElementById('copy-status');

  function commandText(id) {
    const pre = document.getElementById(id);
    if (!pre) return '';
    return [...pre.querySelectorAll('.cmd')].map((el) => el.textContent.trim()).join('\n');
  }

  function fallbackCopy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    area.remove();
    return ok;
  }

  function selectCommand(id) {
    const pre = document.getElementById(id);
    if (!pre) return;
    const range = document.createRange();
    range.selectNodeContents(pre);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-copy]');
    if (!button) return;
    const id = button.dataset.copy;
    const text = commandText(id);
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = fallbackCopy(text);
    }
    const label = button.querySelector('span') || button;
    const original = label.dataset.label || label.textContent;
    label.dataset.label = original;
    if (ok) {
      button.dataset.state = 'done';
      label.textContent = 'Copied';
      status.textContent = 'Install command copied to the clipboard.';
    } else {
      selectCommand(id);
      label.textContent = 'Press Ctrl+C';
      status.textContent = 'Copying is blocked here. The command is selected; press Ctrl+C or Cmd+C to copy it.';
    }
    clearTimeout(button._t);
    button._t = setTimeout(() => {
      delete button.dataset.state;
      label.textContent = original;
    }, 2200);
  });
})();
