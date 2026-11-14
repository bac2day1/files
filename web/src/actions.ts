import { api } from './api';

/** Opens a file on the sharing site in a new tab. The tab is opened first so popup blockers allow it. */
export async function openPublic(path: string): Promise<void> {
  const win = window.open('about:blank', '_blank');
  try {
    const res = await api<{ url: string }>('POST', '/api/preview', { path });
    if (win) win.location.href = res.url;
  } catch (err) {
    win?.close();
    throw err;
  }
}

function click(href: string) {
  const a = document.createElement('a');
  a.href = href;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export const downloadFile = (path: string) => click(`/api/download?path=${encodeURIComponent(path)}`);

export const downloadZip = (paths: string[]) => click(`/api/zip?${paths.map((p) => `p=${encodeURIComponent(p)}`).join('&')}`);
