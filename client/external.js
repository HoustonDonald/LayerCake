import { openExternalLink } from './api.js';

/** The server validates again before invoking Windows; unsupported schemes never leave the page. */
export async function openWebLink(value) {
  const url = new URL(value, window.location.href);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return Promise.reject(new Error('Only HTTP and HTTPS links without credentials can be opened.'));
  return openExternalLink(url.href);
}

export function installExternalLinks() {
  const activate = (event) => {
    if (event.defaultPrevented || event.button > 1) return;
    const link = event.target.closest?.('a[href]');
    if (!link) return;
    let url;
    try { url = new URL(link.getAttribute('href'), window.location.href); } catch { return; }
    if (!['http:', 'https:'].includes(url.protocol) || url.origin === window.location.origin) return;
    event.preventDefault();
    event.stopPropagation();
    void openWebLink(url.href).catch((error) => window.alert(error.message));
  };
  document.addEventListener('click', activate, true);
  document.addEventListener('auxclick', activate, true);
}
