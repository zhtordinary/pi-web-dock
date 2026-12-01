// A small in-memory IDB fixture for React tests. Browser persistence and
// transaction semantics are exercised separately by e2e/prompt-outbox.test.mjs.
export function createPromptOutboxIndexedDb() {
  const stores = new Map();
  const indexes = new Map();
  const copy = value => value === undefined ? undefined : structuredClone(value);
  let opened = false;
  const storeFor = (name, enqueue) => ({
    indexNames: { contains: index => indexes.has(`${name}:${index}`) },
    createIndex(index, key, options) { indexes.set(`${name}:${index}`, { key, unique: options?.unique }); },
    index(index) {
      const definition = indexes.get(`${name}:${index}`);
      if (!definition) throw new Error(`Missing index ${index}`);
      return { get(value) { return enqueue(() => copy([...stores.get(name).values()].find(item => item[definition.key] === value))); } };
    },
    openCursor() { return enqueue(() => null); },
    get(key) { return enqueue(() => copy(stores.get(name).get(key))); },
    getAll() { return enqueue(() => [...stores.get(name).values()].map(copy)); },
    add(value) {
      return enqueue(() => {
        const map = stores.get(name);
        if (map.has(value.id)) throw new Error("Duplicate key");
        for (const [id, definition] of indexes) {
          if (id.startsWith(`${name}:`) && definition.unique && value[definition.key] !== undefined
            && [...map.values()].some(item => item[definition.key] === value[definition.key])) throw new Error("Duplicate index");
        }
        map.set(value.id, copy(value));
      });
    },
    put(value) { return enqueue(() => { stores.get(name).set(value.id, copy(value)); }); },
    delete(key) { return enqueue(() => { stores.get(name).delete(key); }); },
  });
  const database = {
    objectStoreNames: { contains: name => stores.has(name) },
    createObjectStore(name) {
      stores.set(name, new Map());
      return storeFor(name, operation => { const request = {}; queueMicrotask(() => { request.result = operation(); request.onsuccess?.(); }); return request; });
    },
    transaction() {
      let pending = 0, aborted = false, finished = false;
      const tx = {
        oncomplete: null, onerror: null, onabort: null,
        objectStore(name) { if (!stores.has(name)) throw new Error(`Missing store ${name}`); return storeFor(name, enqueue); },
        abort() { if (!aborted && !finished) { aborted = true; queueMicrotask(() => tx.onabort?.()); } },
      };
      const complete = () => { if (!aborted && !finished && pending === 0) { finished = true; tx.oncomplete?.(); } };
      const enqueue = operation => {
        const request = { result: undefined, onsuccess: null, onerror: null };
        pending++;
        queueMicrotask(() => {
          if (aborted) return;
          try { request.result = operation(); request.onsuccess?.(); }
          catch (error) { tx.error = error; aborted = true; request.onerror?.(); tx.onerror?.(); tx.onabort?.(); return; }
          pending--;
          queueMicrotask(complete);
        });
        return request;
      };
      queueMicrotask(complete);
      return tx;
    },
    close() {},
  };
  return {
    open() {
      const request = { result: database, transaction: null, onsuccess: null, onupgradeneeded: null, onerror: null };
      queueMicrotask(() => {
        if (!opened) {
          opened = true;
          request.transaction = { objectStore: name => storeFor(name, operation => { const result = {}; queueMicrotask(() => { result.result = operation(); result.onsuccess?.(); }); return result; }) };
          request.onupgradeneeded?.();
        }
        queueMicrotask(() => request.onsuccess?.());
      });
      return request;
    },
  };
}
