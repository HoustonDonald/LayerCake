import { execFile } from 'node:child_process';
import { encodeCommand, psQuote, WINDOWS_POWERSHELL } from './powershell.js';

/** Only web links may reach the Windows URL association (#246). Never a shell command or file. */
export function externalUrl(value) {
  const refused = () => Object.assign(new Error('Only HTTP and HTTPS links without credentials can be opened.'), { status: 400, code: 'EEXTERNALURL' });
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x20\x7f]/.test(value) || !/^https?:\/\//i.test(value)) throw refused();
  let url;
  try { url = new URL(value); } catch { throw refused(); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.href.length > 4096) throw refused();
  return url.href;
}

export async function openExternal(value) {
  const url = externalUrl(value);
  if (process.env.LAYERCAKE_LAUNCH_DRY_RUN === '1') return { opened: false, url };
  if (process.platform !== 'win32') throw Object.assign(new Error('Opening links in the default browser requires Windows.'), { status: 503, code: 'EEXTERNALPLATFORM' });
  // Start-Process delegates to the user's URL association, outside our isolated
  // app profile. The URL is one quoted literal in a fixed encoded command.
  await new Promise((resolve, reject) => {
    execFile(WINDOWS_POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      encodeCommand(`$ErrorActionPreference='Stop'; Start-Process -FilePath ${psQuote(url)}`)],
    { windowsHide: true, timeout: 8000, maxBuffer: 16384 }, (error) => {
      if (error) reject(Object.assign(new Error('Could not open the link in your default browser.'), { status: 500, code: 'EEXTERNALOPEN' }));
      else resolve();
    });
  });
  return { opened: true, url };
}
