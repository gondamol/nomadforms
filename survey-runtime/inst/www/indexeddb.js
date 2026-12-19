// IndexedDB Manager for NomadForms - Offline Data Storage
// Version 1.0

const DB_NAME = 'nomadforms';
const DB_VERSION = 1;
const STORE_RESPONSES = 'responses';
const STORE_DRAFTS = 'drafts';
const STORE_SURVEYS = 'surveys';
const STORE_SYNC_QUEUE = 'sync_queue';

/*
 * The raw IndexedDB API is event based: IDBRequest and IDBTransaction are not
 * promises, and IDBTransaction has no `complete` property (that comes from
 * the `idb` wrapper library, which this file does not use). Awaiting them
 * resolves immediately with the request object itself, so writes were
 * reported as done before they committed and reads returned IDBRequest
 * objects instead of data. These helpers wrap the events properly.
 */

/**
 * Resolve with request.result on success, reject on error.
 * @param {IDBRequest} request
 * @returns {Promise<*>}
 */
function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Resolve when the transaction commits; reject if it errors or aborts.
 * @param {IDBTransaction} tx
 * @returns {Promise<void>}
 */
function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

/**
 * Get-modify-put of one record inside an already open transaction. The put
 * is issued from the get's success handler, so no await separates the two
 * requests and the transaction cannot auto-commit in between. Missing
 * records are left alone.
 * @param {IDBObjectStore} store
 * @param {IDBValidKey} key
 * @param {function(Object): Object} mutate
 */
function updateInTx(store, key, mutate) {
  const request = store.get(key);
  request.onsuccess = () => {
    if (request.result) {
      store.put(mutate(request.result));
    }
  };
}

class NomadFormsDB {
  constructor() {
    this.db = null;
    this._syncInFlight = null;
  }

  /**
   * Initialize the database
   * @returns {Promise<IDBDatabase>}
   */
  async init() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        this.db = request.result;
        resolve(this.db);
      };

      request.onupgradeneeded = (event) => {
        const db = event.target.result;

        // Create responses store
        if (!db.objectStoreNames.contains(STORE_RESPONSES)) {
          const responsesStore = db.createObjectStore(STORE_RESPONSES, {
            keyPath: 'response_id',
            autoIncrement: false
          });
          responsesStore.createIndex('session_id', 'session_id', { unique: false });
          responsesStore.createIndex('survey_id', 'survey_id', { unique: false });
          responsesStore.createIndex('submitted_at', 'submitted_at', { unique: false });
          // Note: booleans are not valid IndexedDB keys, so records with
          // synced: true/false are never added to this index. Kept so the
          // schema stays unchanged; getUnsyncedResponses() does not use it.
          responsesStore.createIndex('synced', 'synced', { unique: false });
        }

        // Create drafts store
        if (!db.objectStoreNames.contains(STORE_DRAFTS)) {
          const draftsStore = db.createObjectStore(STORE_DRAFTS, {
            keyPath: 'session_id'
          });
          draftsStore.createIndex('saved_at', 'saved_at', { unique: false });
        }

        // Create surveys store (cached survey definitions)
        if (!db.objectStoreNames.contains(STORE_SURVEYS)) {
          const surveysStore = db.createObjectStore(STORE_SURVEYS, {
            keyPath: 'survey_id'
          });
          surveysStore.createIndex('updated_at', 'updated_at', { unique: false });
        }

        // Create sync queue store
        if (!db.objectStoreNames.contains(STORE_SYNC_QUEUE)) {
          const syncStore = db.createObjectStore(STORE_SYNC_QUEUE, {
            keyPath: 'id',
            autoIncrement: true
          });
          syncStore.createIndex('created_at', 'created_at', { unique: false });
          syncStore.createIndex('action', 'action', { unique: false });
        }
      };
    });
  }

  /**
   * Save survey response.
   *
   * The response and its sync-queue entry are written in ONE transaction, so
   * a crash or quota error can never leave a saved response that is not
   * queued for upload (or a queue entry without its response).
   * @param {Object} response - Response object
   * @returns {Promise<string>} response_id
   */
  async saveResponse(response) {
    const tx = this.db.transaction([STORE_RESPONSES, STORE_SYNC_QUEUE], 'readwrite');

    const responseData = {
      ...response,
      response_id: response.response_id || this.generateId(),
      submitted_at: response.submitted_at || new Date().toISOString(),
      synced: false,
      local_only: true
    };

    tx.objectStore(STORE_RESPONSES).put(responseData);
    tx.objectStore(STORE_SYNC_QUEUE).add(this._newSyncItem({
      action: 'save_response',
      data: responseData
    }));
    await txDone(tx);

    return responseData.response_id;
  }

  /**
   * Save draft
   * @param {Object} draft - Draft data
   * @returns {Promise<string>} session_id
   */
  async saveDraft(draft) {
    const tx = this.db.transaction([STORE_DRAFTS], 'readwrite');

    const draftData = {
      ...draft,
      saved_at: new Date().toISOString()
    };

    tx.objectStore(STORE_DRAFTS).put(draftData);
    await txDone(tx);

    console.log('✓ Draft saved:', draftData.session_id);
    return draftData.session_id;
  }

  /**
   * Get draft by session ID
   * @param {string} sessionId - Session ID
   * @returns {Promise<Object|null>}
   */
  async getDraft(sessionId) {
    const tx = this.db.transaction([STORE_DRAFTS], 'readonly');
    const draft = await requestToPromise(tx.objectStore(STORE_DRAFTS).get(sessionId));
    return draft || null;
  }

  /**
   * Get all drafts (oldest first)
   * @returns {Promise<Array>}
   */
  async getAllDrafts() {
    const tx = this.db.transaction([STORE_DRAFTS], 'readonly');
    const index = tx.objectStore(STORE_DRAFTS).index('saved_at');
    return requestToPromise(index.getAll());
  }

  /**
   * Delete draft
   * @param {string} sessionId - Session ID
   * @returns {Promise}
   */
  async deleteDraft(sessionId) {
    const tx = this.db.transaction([STORE_DRAFTS], 'readwrite');
    tx.objectStore(STORE_DRAFTS).delete(sessionId);
    await txDone(tx);
    console.log('✓ Draft deleted:', sessionId);
  }

  /**
   * Get all unsynced responses.
   *
   * Booleans are not valid IndexedDB keys, so the `synced` index never
   * contains these records and `index.getAll(false)` throws a DataError.
   * Scan the store and filter instead (per-device volumes are small).
   * @returns {Promise<Array>}
   */
  async getUnsyncedResponses() {
    const tx = this.db.transaction([STORE_RESPONSES], 'readonly');
    const all = await requestToPromise(tx.objectStore(STORE_RESPONSES).getAll());
    return all.filter((r) => r.synced !== true);
  }

  /**
   * Mark response as synced
   * @param {string} responseId - Response ID
   * @returns {Promise}
   */
  async markAsSynced(responseId) {
    const tx = this.db.transaction([STORE_RESPONSES], 'readwrite');
    this._markSyncedInTx(tx, responseId);
    await txDone(tx);
  }

  /**
   * Add to sync queue
   * @param {Object} item - Sync item
   * @returns {Promise}
   */
  async addToSyncQueue(item) {
    const tx = this.db.transaction([STORE_SYNC_QUEUE], 'readwrite');
    tx.objectStore(STORE_SYNC_QUEUE).add(this._newSyncItem(item));
    await txDone(tx);
  }

  /**
   * Get sync queue (in insertion order)
   * @returns {Promise<Array>}
   */
  async getSyncQueue() {
    const tx = this.db.transaction([STORE_SYNC_QUEUE], 'readonly');
    return requestToPromise(tx.objectStore(STORE_SYNC_QUEUE).getAll());
  }

  /**
   * Remove from sync queue
   * @param {number} id - Sync item ID
   * @returns {Promise}
   */
  async removeFromSyncQueue(id) {
    const tx = this.db.transaction([STORE_SYNC_QUEUE], 'readwrite');
    tx.objectStore(STORE_SYNC_QUEUE).delete(id);
    await txDone(tx);
  }

  /**
   * Process sync queue.
   *
   * Items are sent in order. After the server accepts an item, removing it
   * from the queue and marking its response as synced happen in one
   * transaction. Concurrent calls (e.g. page load and the `online` event)
   * share one run instead of uploading the same items twice.
   * @param {string} serverUrl - Server URL
   * @returns {Promise}
   */
  async processSyncQueue(serverUrl) {
    if (this._syncInFlight) {
      return this._syncInFlight;
    }
    this._syncInFlight = this._processSyncQueue(serverUrl);
    try {
      return await this._syncInFlight;
    } finally {
      this._syncInFlight = null;
    }
  }

  async _processSyncQueue(serverUrl) {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      console.log('⚠ Offline - skipping sync');
      return;
    }

    const queue = await this.getSyncQueue();
    console.log(`📤 Syncing ${queue.length} items...`);

    for (const item of queue) {
      try {
        await this.syncItem(item, serverUrl);
      } catch (error) {
        console.error('✗ Sync failed:', item.id, error);
        await this._recordSyncFailure(item.id, error);
        continue;
      }

      await this._completeSyncItem(item);
      console.log('✓ Synced:', item.action, item.id);
    }

    console.log('✓ Sync complete');
  }

  /**
   * Remove a delivered item from the queue and, for responses, mark the
   * response as synced: both in one transaction.
   * @param {Object} item - Sync item
   * @returns {Promise}
   */
  async _completeSyncItem(item) {
    const isResponse = item.action === 'save_response' && item.data && item.data.response_id;
    const stores = isResponse ? [STORE_SYNC_QUEUE, STORE_RESPONSES] : [STORE_SYNC_QUEUE];
    const tx = this.db.transaction(stores, 'readwrite');
    tx.objectStore(STORE_SYNC_QUEUE).delete(item.id);
    if (isResponse) {
      this._markSyncedInTx(tx, item.data.response_id);
    }
    await txDone(tx);
  }

  /**
   * Increment the retry counter of a queue item and record the error.
   * @param {number} id - Sync item ID
   * @param {Error} error
   * @returns {Promise}
   */
  async _recordSyncFailure(id, error) {
    const tx = this.db.transaction([STORE_SYNC_QUEUE], 'readwrite');
    updateInTx(tx.objectStore(STORE_SYNC_QUEUE), id, (queued) => {
      queued.retries = (queued.retries || 0) + 1;
      queued.last_error = error && error.message ? error.message : String(error);
      queued.last_attempt_at = new Date().toISOString();
      return queued;
    });
    await txDone(tx);
  }

  /**
   * Queue a get-modify-put of a response inside an open transaction. The put
   * is issued from the get's success callback, so the transaction stays
   * active (awaiting between requests can let it auto-commit).
   */
  _markSyncedInTx(tx, responseId) {
    updateInTx(tx.objectStore(STORE_RESPONSES), responseId, (response) => {
      response.synced = true;
      response.synced_at = new Date().toISOString();
      response.local_only = false;
      return response;
    });
  }

  _newSyncItem(item) {
    return {
      ...item,
      created_at: new Date().toISOString(),
      retries: 0,
      last_error: null
    };
  }

  /**
   * Sync individual item to server
   * @param {Object} item - Sync item
   * @param {string} serverUrl - Server URL
   * @returns {Promise}
   */
  async syncItem(item, serverUrl) {
    const endpoint = item.action === 'save_response' 
      ? `${serverUrl}/api/responses`
      : `${serverUrl}/api/sync`;

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(item.data)
    });

    if (!response.ok) {
      throw new Error(`Server error: ${response.status}`);
    }

    return await response.json();
  }

  /**
   * Generate unique ID
   * @returns {string}
   */
  generateId() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
      const r = Math.random() * 16 | 0;
      const v = c === 'x' ? r : (r & 0x3 | 0x8);
      return v.toString(16);
    });
  }

  /**
   * Get database statistics
   * @returns {Promise<Object>}
   */
  async getStats() {
    const tx = this.db.transaction([STORE_RESPONSES, STORE_DRAFTS, STORE_SYNC_QUEUE], 'readonly');

    const [responses, drafts, syncQueue, allResponses] = await Promise.all([
      requestToPromise(tx.objectStore(STORE_RESPONSES).count()),
      requestToPromise(tx.objectStore(STORE_DRAFTS).count()),
      requestToPromise(tx.objectStore(STORE_SYNC_QUEUE).count()),
      requestToPromise(tx.objectStore(STORE_RESPONSES).getAll())
    ]);

    const unsynced = allResponses.filter((r) => r.synced !== true).length;

    return {
      total_responses: responses,
      synced_responses: responses - unsynced,
      unsynced_responses: unsynced,
      drafts: drafts,
      sync_queue: syncQueue
    };
  }

  /**
   * Clear all data (for testing)
   * @returns {Promise}
   */
  async clearAll() {
    const tx = this.db.transaction([STORE_RESPONSES, STORE_DRAFTS, STORE_SURVEYS, STORE_SYNC_QUEUE], 'readwrite');

    tx.objectStore(STORE_RESPONSES).clear();
    tx.objectStore(STORE_DRAFTS).clear();
    tx.objectStore(STORE_SURVEYS).clear();
    tx.objectStore(STORE_SYNC_QUEUE).clear();

    await txDone(tx);
    console.log('✓ All data cleared');
  }
}

// Export for use in other scripts
if (typeof module !== 'undefined' && module.exports) {
  module.exports = NomadFormsDB;
  module.exports.requestToPromise = requestToPromise;
  module.exports.txDone = txDone;
}

