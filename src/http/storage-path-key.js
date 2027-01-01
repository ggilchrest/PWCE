import {win32} from 'node:path';

// Compare resolved names only. The Studio owner still checks disk identity.
export function windowsStoragePathKey(path) {
  // SQLite can remove trailing periods and spaces even after a namespace
  // prefix. Compare the reserved names with those Windows aliases folded.
  return win32.toNamespacedPath(path).replace(/^(\\\\)\.\\/, '$1?\\').replace(/[ .]+(?=\\|$)/g, '').toLowerCase();
}
