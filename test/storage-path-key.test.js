import test from 'node:test';
import assert from 'node:assert/strict';
import {win32} from 'node:path';
import {windowsStoragePathKey} from '../src/http/storage-path-key.js';

// Pure lexical coverage on every host. These are the resolved names passed
// to the production comparison. Actual disk identities still require Windows.
for (const folder of ['C:\\Profile\\Local\\World', '\\\\host\\share\\World']) {
  for (const file of ['state.sqlite', 'state.json']) {
    test('Windows storage aliases resolve to one key for ' + win32.parse(folder).root + file, () => {
      const path = win32.join(folder, file);
      const namespaced = win32.toNamespacedPath(path);
      const key = windowsStoragePathKey(path);
      for (const alias of [namespaced, namespaced + '.', namespaced + ' ', path.toUpperCase(),
        path.replaceAll('\\', '/'), path + '.  ', win32.join(folder+' .', file),
        win32.resolve(folder, '..', 'World', file)]) {
        assert.equal(windowsStoragePathKey(win32.resolve(alias)), key);
      }
      if (folder.startsWith('C:')) {
        assert.equal(windowsStoragePathKey('\\\\.\\'+path), key);
        assert.notEqual(windowsStoragePathKey('D:'+path.slice(2)), key);
      }
      for (const other of [file+'.backup','other-'+file,'other\\'+file,'state '+file]) {
        assert.notEqual(windowsStoragePathKey(win32.join(folder,other)), key);
      }
    });
  }
}

test('Windows normalization leaves distinct shares and different storage formats separate', () => {
  const key = windowsStoragePathKey;
  assert.notEqual(key('\\\\host\\one\\state.json'), key('\\\\host\\two\\state.json'));
  assert.notEqual(key('C:\\store\\state.json'), key('C:\\store\\state.sqlite'));
});
