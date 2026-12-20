// A transaction reads only the rows it touches. Values are parsed into a
// private draft; nested mutation, escaped references and rollback cannot mutate
// committed records. No SQL write transaction is held while a mutator awaits.
export function collectionDraft({ array, keys, count, read }) {
  const cache = new Map();
  let originalKeys;
  const keyList = () => originalKeys ??= keys();
  let length = array ? count() : 0;
  const target = array ? [] : {};
  const entry = key => {
    if (!cache.has(key)) {
      const raw = read(key);
      cache.set(key, { raw, value: raw === undefined ? undefined : JSON.parse(raw), deleted: false });
    }
    return cache.get(key);
  };
  const validIndex = key => typeof key === 'string' && /^(0|[1-9][0-9]*)$/.test(key);
  const proxy = new Proxy(target, {
    get(_target, key) {
      if (array && key === 'length') return length;
      if (typeof key === 'symbol' || array && !validIndex(key)) return Reflect.get(target, key, proxy);
      if (!array && key in Object.prototype && !keyList().includes(key) && !cache.has(key)) return Reflect.get(target, key, proxy);
      const item = entry(String(key));
      return item.deleted ? undefined : item.value;
    },
    set(_target, key, value) {
      if (array && key === 'length') {
        if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid array length');
        for (let i = value; i < length; i++) { const item = entry(String(i)); item.deleted = true; }
        length = value; return true;
      }
      if (typeof key !== 'string' || array && !validIndex(key)) throw new Error('state keys must be JSON keys');
      const item = entry(key);
      item.reinserted ||= item.deleted;
      item.deleted = false; item.value = value;
      if (array && Number(key) >= length) length = Number(key) + 1;
      return true;
    },
    deleteProperty(_target, key) { entry(String(key)).deleted = true; return true; },
    has(_target, key) {
      if (array && key === 'length') return true;
      if (typeof key === 'symbol' || array && !validIndex(key)) return Reflect.has(target, key);
      const item = entry(String(key)); return !item.deleted && item.value !== undefined;
    },
    ownKeys() {
      const result = keyList().filter(key => !cache.get(key)?.deleted && !cache.get(key)?.reinserted);
      const present = new Set(result);
      for (const [key, item] of cache) if (!item.deleted && item.value !== undefined && !present.has(key)) { result.push(key); present.add(key); }
      return array ? [...result, 'length'] : result;
    },
    getOwnPropertyDescriptor(_target, key) {
      if (array && key === 'length') return Reflect.getOwnPropertyDescriptor(target, key);
      const item = entry(String(key));
      return item.deleted || item.value === undefined ? undefined : { value: item.value, writable: true, enumerable: true, configurable: true };
    }
  });
  return {
    proxy,
    changes() {
      return [...cache].flatMap(([key, item]) => {
        const json = item.deleted ? undefined : JSON.stringify(item.value);
        return json === item.raw && !item.reinserted ? [] : [{ key, json, previous: item.raw === undefined ? undefined : JSON.parse(item.raw), value: json === undefined ? undefined : JSON.parse(json), reinserted: item.reinserted }];
      });
    },
    appended() { return [...cache].filter(([, item]) => item.raw === undefined && !item.deleted).map(([, item]) => item.value); }
  };
}
