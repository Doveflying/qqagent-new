export function fileURLToPath(url: string | URL): string {
  const s = String(url);
  if (!s.startsWith('file://')) return s;
  let p = decodeURIComponent(s.replace(/^file:\/\//, ''));
  // Windows 形式的 file:///C:/x 只会在桌面端出现，App 里不会
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  return p;
}

export function pathToFileURL(p: string): URL {
  return new URL(`file://${p.startsWith('/') ? '' : '/'}${p}`);
}

export default { fileURLToPath, pathToFileURL };
