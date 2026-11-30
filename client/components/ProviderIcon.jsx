import React from 'react';

/** Small local symbols; the accompanying text identifies the provider without relying on color. */
export default function ProviderIcon({ tool }) {
  return <svg className={`provider-icon provider-${tool}`} viewBox="0 0 20 20" aria-hidden="true" focusable="false">
    {tool === 'codex'
      ? <><rect x="2" y="3" width="16" height="14" rx="3" /><path d="m6 7 3 3-3 3m5 0h3" /></>
      : <><path d="M10 2v4m0 8v4M2 10h4m8 0h4M4.3 4.3l2.8 2.8m5.8 5.8 2.8 2.8M4.3 15.7l2.8-2.8m5.8-5.8 2.8-2.8" /><circle cx="10" cy="10" r="2.5" /></>}
  </svg>;
}
