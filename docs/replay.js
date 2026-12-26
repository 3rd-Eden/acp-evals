const format = document.querySelector('#format');
const permalink = document.querySelector('#permalink');

function restoreResult() {
  if (location.hash === '#either-format') format.checked = false;
  if (location.hash === '#exact-format') format.checked = true;
}

function resultHash() {
  return format.checked ? '#exact-format' : '#either-format';
}

restoreResult();
window.addEventListener('hashchange', restoreResult);
format.addEventListener('change', function selectResult() {
  history.replaceState(null, '', resultHash());
});

permalink.hidden = location.protocol === 'file:';
permalink.addEventListener('click', async function copyResult() {
  const label = permalink.querySelector('span');
  const link = new URL(location.pathname, location.origin);
  link.hash = resultHash();

  let status = 'Copied link';
  try {
    await navigator.clipboard.writeText(link.href);
  } catch {
    history.replaceState(null, '', link.href);
    status = 'Copy address bar';
  }
  label.textContent = status;
  setTimeout(function resetLink() {
    label.textContent = 'Copy result link';
  }, 2500);
});

for (const button of document.querySelectorAll('.command button')) {
  const command = button.previousElementSibling;
  button.hidden = false;
  button.setAttribute('aria-live', 'polite');

  button.addEventListener('click', async function copyCommand() {
    let status = 'Copied';
    try {
      await navigator.clipboard.writeText(command.textContent);
    } catch {
      window.getSelection().selectAllChildren(command);
      status = 'Selected';
    }
    button.textContent = status;
    setTimeout(function resetCopy() {
      button.textContent = 'Copy';
    }, 2500);
  });
}
