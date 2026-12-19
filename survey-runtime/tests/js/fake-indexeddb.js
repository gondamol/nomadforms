// Minimal in-memory IndexedDB for tests (no dependencies).
//
// It models the parts of the real API that matter for indexeddb.js:
//   * IDBRequest / IDBTransaction are event based and NOT thenables, and a
//     transaction has no `complete` property (so `await store.put(...)` or
//     `await tx.complete` does not wait for anything, as in a browser);
//   * requests run asynchronously, in order, one per macrotask; a transaction
//     commits once it has no pending requests after a task, and further
//     requests on it then throw TransactionInactiveError;
//   * changes are applied to a private copy and only become visible on
//     commit; a failed request aborts the transaction and rolls it back;
//   * booleans (and other non-key types) are invalid keys: get/put/getAll
//     with one throw DataError, and such records are left out of indexes;
//   * readonly transactions reject writes.
// `factory.failNextWrite(storeName)` makes the next write to a store fail,
// to test atomicity.

'use strict';

class FakeDOMException extends Error {
  constructor(message, name) {
    super(message);
    this.name = name;
  }
}

function isValidKey(key) {
  if (typeof key === 'number') return !Number.isNaN(key);
  if (typeof key === 'string') return true;
  if (key instanceof Date) return !Number.isNaN(key.getTime());
  if (Array.isArray(key)) return key.every(isValidKey);
  return false;
}

function keyRank(key) {
  if (typeof key === 'number') return 1;
  if (key instanceof Date) return 2;
  if (typeof key === 'string') return 3;
  return 4;
}

function compareKeys(a, b) {
  const ra = keyRank(a);
  const rb = keyRank(b);
  if (ra !== rb) return ra - rb;
  if (Array.isArray(a)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = compareKeys(a[i], b[i]);
      if (c !== 0) return c;
    }
    return a.length - b.length;
  }
  const va = a instanceof Date ? a.getTime() : a;
  const vb = b instanceof Date ? b.getTime() : b;
  return va < vb ? -1 : va > vb ? 1 : 0;
}

function assertKey(key) {
  if (!isValidKey(key)) {
    throw new FakeDOMException('The parameter is not a valid key.', 'DataError');
  }
}

function extractKey(value, keyPath) {
  return keyPath.split('.').reduce((v, part) => (v == null ? undefined : v[part]), value);
}

class StoreData {
  constructor(name, options) {
    this.name = name;
    this.keyPath = options.keyPath || null;
    this.autoIncrement = !!options.autoIncrement;
    this.nextKey = 1;
    this.records = new Map(); // serialised key -> { key, value }
    this.indexes = new Map(); // name -> keyPath
  }

  clone() {
    const copy = new StoreData(this.name, { keyPath: this.keyPath, autoIncrement: this.autoIncrement });
    copy.nextKey = this.nextKey;
    copy.indexes = new Map(this.indexes);
    for (const [k, rec] of this.records) {
      copy.records.set(k, { key: rec.key, value: structuredClone(rec.value) });
    }
    return copy;
  }

  sorted() {
    return [...this.records.values()].sort((a, b) => compareKeys(a.key, b.key));
  }
}

const ser = (key) => JSON.stringify([keyRank(key), key instanceof Date ? key.getTime() : key]);

class FakeRequest {
  constructor(source, transaction) {
    this.source = source;
    this.transaction = transaction;
    this.result = undefined;
    this.error = null;
    this.readyState = 'pending';
    this.onsuccess = null;
    this.onerror = null;
  }
}

class FakeTransaction {
  constructor(db, storeNames, mode) {
    this.db = db;
    this.mode = mode;
    this.objectStoreNames = storeNames;
    this.error = null;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    this._queue = [];
    this._finished = false;
    this._working = new Map();
    for (const name of storeNames) {
      if (!db._stores.has(name)) {
        throw new FakeDOMException(`No objectStore named ${name}`, 'NotFoundError');
      }
    }
    // Transactions run one at a time (a simplification of IndexedDB's
    // scope-based scheduling); each works on a snapshot taken when it starts.
    if (mode !== 'versionchange') db._schedule(this);
  }

  _start() {
    for (const name of this.objectStoreNames) {
      this._working.set(name, this.db._stores.get(name).clone());
    }
    setTimeout(() => this._step(), 0);
  }

  objectStore(name) {
    if (!this.objectStoreNames.includes(name)) {
      throw new FakeDOMException(`${name} is not in this transaction`, 'NotFoundError');
    }
    return new FakeObjectStore(this, name);
  }

  abort() {
    this._abort(new FakeDOMException('Transaction aborted', 'AbortError'));
  }

  _enqueue(source, op, isWrite, storeName) {
    if (this._finished) {
      throw new FakeDOMException('The transaction has finished.', 'TransactionInactiveError');
    }
    if (isWrite && this.mode === 'readonly') {
      throw new FakeDOMException('The transaction is read-only.', 'ReadOnlyError');
    }
    const request = new FakeRequest(source, this);
    this._queue.push({ request, op, isWrite, storeName });
    return request;
  }

  _step() {
    if (this._finished) return;
    const next = this._queue.shift();
    if (!next) {
      this._finished = true;
      for (const [name, data] of this._working) this.db._stores.set(name, data);
      this.db._finished(this);
      if (this.oncomplete) this.oncomplete({ target: this });
      return;
    }
    const { request, op, isWrite, storeName } = next;
    try {
      if (isWrite && this.db._factory._failNext.has(storeName)) {
        this.db._factory._failNext.delete(storeName);
        throw new FakeDOMException('Injected write failure', 'QuotaExceededError');
      }
      request.result = op(this._working.get(storeName));
      request.readyState = 'done';
      if (request.onsuccess) request.onsuccess({ target: request });
    } catch (err) {
      request.error = err;
      request.readyState = 'done';
      if (request.onerror) request.onerror({ target: request });
      this.error = err;
      if (this.onerror) this.onerror({ target: request });
      this._abort(err);
      return;
    }
    setTimeout(() => this._step(), 0);
  }

  _abort(err) {
    if (this._finished) return;
    this._finished = true;
    this.error = this.error || err;
    this._queue = [];
    this.db._finished(this);
    if (this.onabort) this.onabort({ target: this });
  }
}

class FakeIndex {
  constructor(store, name, keyPath) {
    this._store = store;
    this.name = name;
    this.keyPath = keyPath;
  }

  _entries(data) {
    return data.sorted()
      .map((rec) => ({ ikey: extractKey(rec.value, this.keyPath), rec }))
      .filter((e) => isValidKey(e.ikey))
      .sort((a, b) => compareKeys(a.ikey, b.ikey) || compareKeys(a.rec.key, b.rec.key));
  }

  getAll(query) {
    if (query !== undefined) assertKey(query);
    return this._store._tx._enqueue(this, (data) => this._entries(data)
      .filter((e) => query === undefined || compareKeys(e.ikey, query) === 0)
      .map((e) => structuredClone(e.rec.value)), false, this._store.name);
  }

  get(query) {
    assertKey(query);
    return this._store._tx._enqueue(this, (data) => {
      const hit = this._entries(data).find((e) => compareKeys(e.ikey, query) === 0);
      return hit ? structuredClone(hit.rec.value) : undefined;
    }, false, this._store.name);
  }

  count() {
    return this._store._tx._enqueue(this, (data) => this._entries(data).length, false, this._store.name);
  }
}

class FakeObjectStore {
  constructor(tx, name) {
    this._tx = tx;
    this.name = name;
    const data = tx.db._stores.get(name);
    this.keyPath = data.keyPath;
    this.autoIncrement = data.autoIncrement;
  }

  _write(value, key, noOverwrite) {
    const data = this._tx.db._stores.get(this.name);
    let k = key;
    if (data.keyPath) {
      if (key !== undefined) {
        throw new FakeDOMException('Key given for in-line keys store', 'DataError');
      }
      k = extractKey(value, data.keyPath);
      if (k === undefined && !data.autoIncrement) {
        throw new FakeDOMException('Missing key path value', 'DataError');
      }
    }
    if (k !== undefined) assertKey(k);
    const cloned = structuredClone(value);
    return this._tx._enqueue(this, (d) => {
      let finalKey = k;
      if (finalKey === undefined) {
        finalKey = d.nextKey++;
        if (d.keyPath) cloned[d.keyPath] = finalKey;
      } else if (typeof finalKey === 'number' && d.autoIncrement && finalKey >= d.nextKey) {
        d.nextKey = Math.floor(finalKey) + 1;
      }
      if (noOverwrite && d.records.has(ser(finalKey))) {
        throw new FakeDOMException('Key already exists', 'ConstraintError');
      }
      d.records.set(ser(finalKey), { key: finalKey, value: cloned });
      return finalKey;
    }, true, this.name);
  }

  put(value, key) { return this._write(value, key, false); }

  add(value, key) { return this._write(value, key, true); }

  get(key) {
    assertKey(key);
    return this._tx._enqueue(this, (d) => {
      const rec = d.records.get(ser(key));
      return rec ? structuredClone(rec.value) : undefined;
    }, false, this.name);
  }

  getAll(query) {
    if (query !== undefined) assertKey(query);
    return this._tx._enqueue(this, (d) => d.sorted()
      .filter((rec) => query === undefined || compareKeys(rec.key, query) === 0)
      .map((rec) => structuredClone(rec.value)), false, this.name);
  }

  delete(key) {
    assertKey(key);
    return this._tx._enqueue(this, (d) => { d.records.delete(ser(key)); }, true, this.name);
  }

  clear() {
    return this._tx._enqueue(this, (d) => { d.records.clear(); }, true, this.name);
  }

  count() {
    return this._tx._enqueue(this, (d) => d.records.size, false, this.name);
  }

  index(name) {
    const data = this._tx.db._stores.get(this.name);
    if (!data.indexes.has(name)) {
      throw new FakeDOMException(`No index named ${name}`, 'NotFoundError');
    }
    return new FakeIndex(this, name, data.indexes.get(name));
  }

  createIndex(name, keyPath) {
    this._tx.db._stores.get(this.name).indexes.set(name, keyPath);
    return new FakeIndex(this, name, keyPath);
  }
}

class FakeDatabase {
  constructor(factory, name, version) {
    this._factory = factory;
    this.name = name;
    this.version = version;
    this._stores = new Map();
    this._upgradeTx = null;
    this._active = null;
    this._waiting = [];
    const self = this;
    this.objectStoreNames = {
      contains: (n) => self._stores.has(n),
      get length() { return self._stores.size; }
    };
  }

  _schedule(tx) {
    this._waiting.push(tx);
    if (!this._active) this._startNext();
  }

  _startNext() {
    const next = this._waiting.shift();
    this._active = next || null;
    if (next) next._start();
  }

  _finished(tx) {
    if (this._active === tx) {
      this._active = null;
      setTimeout(() => { if (!this._active) this._startNext(); }, 0);
    }
  }

  createObjectStore(name, options = {}) {
    if (!this._upgradeTx) {
      throw new FakeDOMException('Not in a versionchange transaction', 'InvalidStateError');
    }
    const data = new StoreData(name, options);
    this._stores.set(name, data);
    return new FakeObjectStore(this._upgradeTx, name);
  }

  transaction(storeNames, mode = 'readonly') {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    return new FakeTransaction(this, names, mode);
  }

  close() {}
}

class FakeIDBFactory {
  constructor() {
    this._dbs = new Map();
    this._failNext = new Set();
  }

  failNextWrite(storeName) {
    this._failNext.add(storeName);
  }

  open(name, version = 1) {
    const request = new FakeRequest(null, null);
    request.onupgradeneeded = null;
    setTimeout(() => {
      let db = this._dbs.get(name);
      const oldVersion = db ? db.version : 0;
      if (!db) {
        db = new FakeDatabase(this, name, version);
        this._dbs.set(name, db);
      }
      if (version > oldVersion) {
        db.version = version;
        // Schema changes apply directly to the database in this fake.
        const upgradeTx = new FakeTransaction(db, [], 'versionchange');
        upgradeTx._finished = true;
        db._upgradeTx = upgradeTx;
        request.result = db;
        if (request.onupgradeneeded) {
          request.onupgradeneeded({ target: request, oldVersion, newVersion: version });
        }
        db._upgradeTx = null;
      }
      request.result = db;
      request.readyState = 'done';
      if (request.onsuccess) request.onsuccess({ target: request });
    }, 0);
    return request;
  }
}

module.exports = { FakeIDBFactory, FakeDOMException };
