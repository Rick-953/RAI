/* Raw, private conversation cache. Tokens, cookies and rendered HTML never enter IndexedDB. */
(function () {
  'use strict';

  const DB_NAME = 'rai-conversation-cache-v1';
  const DB_VERSION = 1;
  const DB_OPEN_TIMEOUT_MS = 1500;
  const DB_OPEN_RETRY_MS = 15000;
  const MESSAGE_FORMAT_VERSION = 3;
  const PAGE_SIZE = 50;
  const MAX_BYTES = 250 * 1024 * 1024;
  const MAX_RESOURCE_BYTES = 25 * 1024 * 1024;
  let dbPromise = null;
  let nextOpenAt = 0;
  let accountId = '';
  let enabled = true;

  function openDb() {
    if (dbPromise) return dbPromise;
    if (Date.now() < nextOpenAt) return Promise.resolve(null);
    const opening = new Promise((resolve) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      const timeout = setTimeout(() => resolve(null), DB_OPEN_TIMEOUT_MS);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: ['accountId', 'sessionId'] });
        if (!db.objectStoreNames.contains('messages')) db.createObjectStore('messages', { keyPath: ['accountId', 'sessionId'] });
        if (!db.objectStoreNames.contains('assets')) db.createObjectStore('assets', { keyPath: ['accountId', 'url'] });
      };
      request.onerror = request.onblocked = () => {
        clearTimeout(timeout);
        resolve(null);
      };
      request.onsuccess = () => {
        clearTimeout(timeout);
        const db = request.result;
        if (dbPromise !== opening) {
          db.close();
          return;
        }
        const forgetConnection = () => { if (dbPromise === opening) dbPromise = null; };
        db.onclose = forgetConnection;
        db.onversionchange = () => { forgetConnection(); db.close(); };
        resolve(db);
      };
    }).catch(() => null).then(db => {
      if (!db) {
        nextOpenAt = Date.now() + DB_OPEN_RETRY_MS;
        dbPromise = null;
      }
      return db;
    });
    dbPromise = opening;
    return opening;
  }

  async function transaction(stores, mode, callback) {
    const db = await openDb();
    if (!db) return;
    // The network remains authoritative when the optional store is unavailable.
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      let result;
      try { result = callback(tx); } catch (error) { tx.abort(); reject(error); return; }
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    }).catch(() => undefined);
  }

  function requestValue(request) {
    return new Promise((resolve) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(undefined);
    });
  }

  function accountRange(key) {
    return IDBKeyRange.bound([key], [key, []]);
  }

  function clearAccount(key) {
    return transaction(['meta', 'sessions', 'messages', 'assets'], 'readwrite', (tx) => {
      tx.objectStore('meta').delete(`manifest:${key}`);
      tx.objectStore('meta').delete(accountRange(key));
      for (const name of ['sessions', 'messages', 'assets']) tx.objectStore(name).delete(accountRange(key));
    });
  }

  async function readCachedRow(storeName, rowKey, read) {
    let result = null;
    await transaction([storeName, 'meta', 'sessions'], 'readwrite', (tx) => {
      const store = tx.objectStore(storeName);
      const request = store.get(rowKey);
      const metaKey = [rowKey[0], storeName, rowKey[1]];
      const meta = tx.objectStore('meta');
      const info = meta.get(metaKey);
      info.onsuccess = () => {
        if (!request.result && !info.result) return;
        const previousTime = info.result?.time;
        result = request.result && info.result ? read(request.result, info.result) : null;
        if (!result) {
          store.delete(rowKey);
          meta.delete(metaKey);
          if (storeName === 'messages') tx.objectStore('sessions').delete(olderRange(...rowKey));
        }
        else if (info.result.time !== previousTime) meta.put(info.result);
      };
    });
    return result;
  }

  function currentAccount() {
    return enabled && accountId ? accountId : '';
  }

  function messageBytes(messages) {
    try { return new Blob([JSON.stringify(messages || [])]).size; } catch (_) { return 0; }
  }

  function evictAccountRows(tx, account) {
    const meta = tx.objectStore('meta');
    const request = meta.getAll(accountRange(account));
    request.onsuccess = () => {
      const entries = request.result;
      let total = entries.reduce((sum, entry) => sum + entry.size, 0);
      if (total <= MAX_BYTES) return;
      entries.sort((left, right) => (left.key[1] === 'messages') - (right.key[1] === 'messages') || left.time - right.time);
      for (const entry of entries) {
        if (total <= MAX_BYTES) break;
        const [rowAccount, store, item] = entry.key;
        tx.objectStore(store).delete([rowAccount, item]);
        if (store === 'messages') tx.objectStore('sessions').delete(olderRange(rowAccount, item));
        meta.delete(entry.key);
        total -= entry.size;
      }
    };
  }

  function putCachedRow(storeName, id, row, time) {
    return transaction(['assets', 'messages', 'sessions', 'meta'], 'readwrite', tx => {
      const meta = tx.objectStore('meta');
      tx.objectStore(storeName).put(row);
      meta.put({ key: [row.accountId, storeName, id], size: row.size, time, revision: row.revision, formatVersion: row.formatVersion });
      evictAccountRows(tx, row.accountId);
      return true;
    });
  }

  // The existing sessions store has the same compound key and is cleared with
  // the account. An array key separates older pages from string session IDs.
  function olderRange(account, id) {
    return IDBKeyRange.bound([account, [id, 0]], [account, [id, []]]);
  }

  function storeHistory(sessionId, messages, revision, offset, more, etag, options) {
    const account = currentAccount();
    if (!account || !sessionId || !Array.isArray(messages) || !Number.isSafeInteger(offset) || offset < 0) return;
    const id = String(sessionId);
    const version = Number(revision || 0);
    const time = options.touch === false ? Number(options.lastOpenedAt || 0) : Date.now();
    const size = messageBytes(messages);
    return transaction(['messages', 'sessions', 'assets', 'meta'], 'readwrite', tx => {
      const meta = tx.objectStore('meta');
      const older = tx.objectStore('sessions');
      const key = [account, 'messages', id];
      const request = meta.get(key);
      request.onsuccess = () => {
        const previous = request.result;
        const same = previous?.revision === version && previous?.formatVersion === MESSAGE_FORMAT_VERSION;
        // A late reply from another tab cannot roll back a newer snapshot.
        // Locally authored custom-model drafts have no server revision yet.
        if (revision != null && previous?.revision > version) return;
        if (offset && (!same || previous.loaded !== offset || !previous.more)) return;
        if (!offset && more && same && previous.loaded >= messages.length) return;
        if (!offset) older.delete(olderRange(account, id));
        for (let end = messages.length, pos = offset; end > 0 || pos === 0; end -= PAGE_SIZE, pos += PAGE_SIZE) {
          const start = Math.max(0, end - PAGE_SIZE);
          const row = {
            accountId: account, sessionId: pos ? [id, pos] : id, revision: version,
            messages: messages.slice(start, end), complete: !more && !start, nextOffset: pos + end - start,
            etag: pos ? '' : String(etag || ''), formatVersion: MESSAGE_FORMAT_VERSION, updatedAt: time
          };
          (pos ? older : tx.objectStore('messages')).put(row);
          if (!start) break;
        }
        meta.put({ key, size: offset ? previous.size + size : size, time, revision: version,
          loaded: offset + messages.length, more, formatVersion: MESSAGE_FORMAT_VERSION });
        evictAccountRows(tx, account);
      };
    });
  }

  function deleteCachedRow(storeName, account, id) {
    return transaction([storeName, 'meta', 'sessions'], 'readwrite', tx => {
      tx.objectStore(storeName).delete([account, id]);
      if (storeName === 'messages') tx.objectStore('sessions').delete(olderRange(account, id));
      tx.objectStore('meta').delete([account, storeName, id]);
    });
  }

  async function cacheEntries(storeName) {
    const key = currentAccount();
    if (!key) return [];
    const range = storeName ? IDBKeyRange.bound([key, storeName], [key, storeName, []]) : accountRange(key);
    return transaction(['meta'], 'readonly', tx => requestValue(tx.objectStore('meta').getAll(range)));
  }

  const api = {
    async openForUser(userId) {
      accountId = `${new URL(window.RAI_API_BASE, window.location.href).href}|${String(userId)}`;
      try { enabled = localStorage.getItem('rai_conversation_cache_enabled') !== '0'; } catch (_) { enabled = true; }
      if (enabled) await clearAccount(`${window.location.origin}|${String(userId)}`);
      return enabled;
    },
    isEnabled() { return enabled; },
    async setEnabled(next) {
      enabled = next !== false;
      try { localStorage.setItem('rai_conversation_cache_enabled', enabled ? '1' : '0'); } catch (_) { /* private mode */ }
      if (!enabled && accountId) await this.clearCurrentAccount();
      return enabled;
    },
    async getManifest() {
      const key = currentAccount();
      if (!key) return null;
      return transaction(['meta'], 'readonly', (tx) => requestValue(tx.objectStore('meta').get(`manifest:${key}`)));
    },
    async putManifest(manifest, etag) {
      const key = currentAccount();
      if (!key || !manifest) return;
      await transaction(['meta'], 'readwrite', (tx) => tx.objectStore('meta').put({
        key: `manifest:${key}`, accountId: key, manifest, etag: String(etag || ''), updatedAt: Date.now()
      }));
    },
    async getConversation(sessionId, options = {}) {
      const key = currentAccount();
      if (!key || !sessionId) return null;
      const rowKey = [key, String(sessionId)];
      return readCachedRow('messages', rowKey, (row, metadata) => {
        if (Number(row.formatVersion || 0) !== MESSAGE_FORMAT_VERSION) return null;
        if (options.touch !== false) metadata.time = Date.now();
        row.lastOpenedAt = metadata.time;
        return row;
      });
    },
    async getOlderPage(sessionId, offset, revision) {
      const key = currentAccount();
      if (!key || !sessionId) return null;
      const row = await transaction(['sessions'], 'readonly', tx =>
        requestValue(tx.objectStore('sessions').get([key, [String(sessionId), offset]])));
      return row?.revision === revision && row.formatVersion === MESSAGE_FORMAT_VERSION ? row : null;
    },
    async putConversation(sessionId, messages, revision, etag, options = {}) {
      await storeHistory(sessionId, messages, revision, 0, false, etag, options);
    },
    async putConversationPage(sessionId, messages, revision, offset, hasMoreOlder, options = {}) {
      await storeHistory(sessionId, messages, revision, offset, hasMoreOlder, options.etag, options);
    },
    async deleteConversation(sessionId) {
      const key = currentAccount();
      if (!key || !sessionId) return;
      await deleteCachedRow('messages', key, String(sessionId));
    },
    async cachedConversationIds() {
      return (await cacheEntries('messages') || []).map(entry => entry.key[2]);
    },
    async cachedConversationRevisions() {
      return (await cacheEntries('messages'))
        ?.filter((row) => Number(row.formatVersion || 0) === MESSAGE_FORMAT_VERSION)
        .map((row) => ({
          sessionId: row.key[2],
          revision: Number(row.revision || 0)
        }));
    },
    async getAsset(url) {
      const key = currentAccount();
      if (!key || !url) return null;
      const rowKey = [key, String(url)];
      return readCachedRow('assets', rowKey, (row, metadata) => {
        if (row.expiresAt && Number(row.expiresAt) <= Date.now()) return null;
        row.lastUsedAt = metadata.time = Date.now();
        return row;
      });
    },
    async putAsset(url, blob, options = {}) {
      const key = currentAccount();
      if (!key || !url || !(blob instanceof Blob) || blob.size > MAX_RESOURCE_BYTES) return false;
      const expiresAt = Number(options.expiresAt || 0);
      if (expiresAt && expiresAt <= Date.now()) return false;
      return await putCachedRow('assets', String(url), {
        accountId: key, url: String(url), blob, etag: String(options.etag || ''), expiresAt,
        size: blob.size, updatedAt: Date.now()
      }, Date.now()) === true;
    },
    async deleteAsset(url) {
      const key = currentAccount();
      if (!key || !url) return;
      await deleteCachedRow('assets', key, String(url));
    },
    async usage() {
      return (await cacheEntries() || []).reduce((sum, row) => sum + row.size, 0);
    },
    async clearCurrentAccount() {
      if (accountId) await clearAccount(accountId);
    }
  };

  window.RAIConversationCache = api;
}());
