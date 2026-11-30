/*
 * Candidate IndexedDB persistence layer for Tô no Corre.
 * Partially integrated into the isolated candidate only. Never deploy/use until integration and browser/backend gates pass.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.TncLocalStore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const DB_NAME = "tnc-local-v2";
  const DB_VERSION = 1;
  const STORE_AGENDA = "agenda";
  const STORE_AGENDA_OUTBOX = "agenda_outbox";
  const STORE_META = "sync_meta";
  const STORE_PREFS = "preferences";
  const STORE_PREF_OUTBOX = "preferences_outbox";

  function requireUid(uid) {
    if (typeof uid !== "string" || !uid.trim()) throw new TypeError("authenticated_uid_required");
    return uid;
  }
  function requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("indexeddb_request_failed"));
    });
  }
  function transactionDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error || new Error("indexeddb_transaction_aborted"));
      tx.onerror = () => reject(tx.error || new Error("indexeddb_transaction_failed"));
    });
  }
  function canonical(value) {
    if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
    if (value && typeof value === "object") return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
    return JSON.stringify(value);
  }
  function validateList(list) {
    if (!Array.isArray(list)) throw new TypeError("agenda_list_must_be_array");
    const ids = new Set();
    for (const item of list) {
      if (!item || (typeof item.id !== "string" && typeof item.id !== "number") || String(item.id) === "") throw new TypeError("agenda_item_id_required");
      const id = String(item.id);
      if (ids.has(id)) throw new TypeError("duplicate_agenda_item_id:" + id);
      ids.add(id);
    }
  }

  function open(factory) {
    const idb = factory || (typeof indexedDB !== "undefined" ? indexedDB : null);
    if (!idb) return Promise.reject(new Error("indexeddb_unavailable"));
    return new Promise((resolve, reject) => {
      const req = idb.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_AGENDA)) {
          const store = db.createObjectStore(STORE_AGENDA, { keyPath: ["uid", "type", "id"] });
          store.createIndex("by_owner_type", ["uid", "type"], { unique: false });
          store.createIndex("by_owner", "uid", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_AGENDA_OUTBOX)) {
          const store = db.createObjectStore(STORE_AGENDA_OUTBOX, { keyPath: ["uid", "type", "id"] });
          store.createIndex("by_owner", "uid", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META, { keyPath: "uid" });
        if (!db.objectStoreNames.contains(STORE_PREFS)) {
          const store = db.createObjectStore(STORE_PREFS, { keyPath: ["uid", "key"] });
          store.createIndex("by_owner", "uid", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_PREF_OUTBOX)) {
          const store = db.createObjectStore(STORE_PREF_OUTBOX, { keyPath: ["uid", "key"] });
          store.createIndex("by_owner", "uid", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("indexeddb_open_failed"));
      req.onblocked = () => reject(new Error("indexeddb_open_blocked"));
    });
  }

  async function createLocalStore(options) {
    options = options || {};
    const db = await open(options.indexedDB);
    let closed = false;
    function tx(stores, mode) {
      if (closed) throw new Error("local_store_closed");
      return db.transaction(stores, mode || "readonly");
    }
    function close() { closed = true; db.close(); }

    async function readAgendaList(uid, type) {
      requireUid(uid);
      if (type !== "event" && type !== "task") throw new TypeError("invalid_agenda_type");
      const t = tx([STORE_AGENDA]);
      const rows = await requestResult(t.objectStore(STORE_AGENDA).index("by_owner_type").getAll([uid, type]));
      await transactionDone(t);
      return rows.map(row => structuredClone(row.payload)).sort((a,b) => String(a.id).localeCompare(String(b.id)));
    }

    async function readAgendaRecords(uid, type) {
      requireUid(uid);
      if (type !== "event" && type !== "task") throw new TypeError("invalid_agenda_type");
      const t = tx([STORE_AGENDA]);
      const rows = await requestResult(t.objectStore(STORE_AGENDA).index("by_owner_type").getAll([uid, type]));
      await transactionDone(t);
      return rows.map(row => structuredClone(row));
    }

    async function compareAndUpdateAgendaItem(uid, type, idValue, payload, expectedLocalRevision) {
      requireUid(uid);
      if (type !== "event" && type !== "task") throw new TypeError("invalid_agenda_type");
      const id = String(idValue);
      if (!id) throw new TypeError("agenda_item_id_required");
      if (payload !== null && (!payload || String(payload.id) !== id)) throw new TypeError("agenda_payload_id_mismatch");
      const t = tx([STORE_AGENDA, STORE_AGENDA_OUTBOX, STORE_META], "readwrite");
      const agenda = t.objectStore(STORE_AGENDA), outbox = t.objectStore(STORE_AGENDA_OUTBOX), metaStore = t.objectStore(STORE_META);
      const key = [uid, type, id];
      const current = await requestResult(agenda.get(key));
      const actualLocalRevision = current ? Number(current.localRevision || 0) : 0;
      if (actualLocalRevision !== Number(expectedLocalRevision || 0)) {
        await transactionDone(t);
        return { status: "conflict", current: current ? structuredClone(current) : null };
      }
      const pending = await requestResult(outbox.get(key));
      const meta = await requestResult(metaStore.get(uid)) || { uid, versions: {} };
      const localRevision = actualLocalRevision + 1;
      const operation = {
        uid, type, id, deleted: payload === null,
        payload: payload === null ? null : structuredClone(payload),
        baseVersion: pending ? pending.baseVersion : ((meta.versions || {})[type + ":" + id] ?? null),
        localRevision: (pending ? Number(pending.localRevision || 0) : 0) + 1,
        updatedAt: Date.now()
      };
      if (pending && pending.conflict) operation.conflict = structuredClone(pending.conflict);
      if (payload === null) agenda.delete(key);
      else agenda.put({ uid, type, id, payload: structuredClone(payload), localRevision });
      outbox.put(operation);
      await transactionDone(t);
      return { status: "applied", operation, localRevision };
    }

    async function ensureAgendaDefaults(uid, type, defaults, trackOutbox) {
      requireUid(uid);
      if (type !== "event" && type !== "task") throw new TypeError("invalid_agenda_type");
      validateList(defaults);
      const t=tx([STORE_AGENDA,STORE_AGENDA_OUTBOX,STORE_META],"readwrite"), agenda=t.objectStore(STORE_AGENDA), outbox=t.objectStore(STORE_AGENDA_OUTBOX), metaStore=t.objectStore(STORE_META);
      const meta=await requestResult(metaStore.get(uid))||{uid,versions:{},initializedTypes:{}};meta.initializedTypes=meta.initializedTypes||{};
      const existing=await requestResult(agenda.index("by_owner_type").getAllKeys([uid,type]));
      const pending=await requestResult(outbox.index("by_owner").getAll(uid));
      const initialized=meta.initializedTypes[type]===true;
      const seeded=!initialized&&!existing.length&&!pending.some(row=>row.type===type);
      if (seeded) defaults.forEach(item=>{
        const id=String(item.id);
        agenda.put({uid,type,id,payload:structuredClone(item),localRevision:trackOutbox?1:0});
        if(trackOutbox) outbox.put({uid,type,id,deleted:false,payload:structuredClone(item),baseVersion:null,localRevision:1,updatedAt:Date.now()});
      });
      meta.initializedTypes[type]=true;metaStore.put(meta);await transactionDone(t);
      return {seeded,items:await readAgendaList(uid,type)};
    }

    async function mergeRemoteAgenda(uid, type, serverRows) {
      requireUid(uid);
      if (type !== "event" && type !== "task") throw new TypeError("invalid_agenda_type");
      if (!Array.isArray(serverRows)) throw new TypeError("server_rows_must_be_array");
      const t = tx([STORE_AGENDA, STORE_AGENDA_OUTBOX, STORE_META], "readwrite");
      const agenda = t.objectStore(STORE_AGENDA), outbox = t.objectStore(STORE_AGENDA_OUTBOX), metaStore = t.objectStore(STORE_META);
      const meta = await requestResult(metaStore.get(uid)) || { uid, versions: {} };
      meta.versions = meta.versions || {}; meta.initializedTypes = meta.initializedTypes || {}; if (serverRows.length) meta.initializedTypes[type] = true;
      for (const row of serverRows) {
        const id = String(row.item_id);
        if (!id || (row.item_type && row.item_type !== type)) { try { t.abort(); } catch (_) {} throw new TypeError("invalid_server_agenda_row"); }
        const key = [uid, type, id], pending = await requestResult(outbox.get(key));
        if (pending) continue;
        const payload = row.payload && row.payload._deleted !== true ? structuredClone(row.payload) : null;
        if (payload) agenda.put({ uid, type, id, payload, localRevision: 0 }); else agenda.delete(key);
        meta.versions[type + ":" + id] = Number(row.version);
      }
      metaStore.put(meta);
      await transactionDone(t);
      return true;
    }

    async function updateAgendaList(uid, type, updater, options) {
      requireUid(uid);
      if (type !== "event" && type !== "task") throw new TypeError("invalid_agenda_type");
      if (typeof updater !== "function") throw new TypeError("agenda_updater_required");
      const trackOutbox = !options || options.trackOutbox !== false;
      const t = tx([STORE_AGENDA, STORE_AGENDA_OUTBOX, STORE_META], "readwrite");
      const agenda = t.objectStore(STORE_AGENDA), outbox = t.objectStore(STORE_AGENDA_OUTBOX), metaStore = t.objectStore(STORE_META);
      const existingRows = await requestResult(agenda.index("by_owner_type").getAll([uid, type]));
      const meta = await requestResult(metaStore.get(uid)) || { uid, versions: {} };
      meta.initializedTypes = meta.initializedTypes || {}; meta.initializedTypes[type] = true;
      const before = existingRows.map(row => row.payload);
      let after;
      try { after = updater(before.map(item => structuredClone(item))); validateList(after); }
      catch (e) { try { t.abort(); } catch (_) {} throw e; }
      if (!Array.isArray(after)) { try { t.abort(); } catch (_) {} throw new TypeError("agenda_updater_must_return_array"); }
      const beforeById = new Map(before.map(item => [String(item.id), item]));
      const existingById = new Map(existingRows.map(row => [String(row.id), row]));
      const afterById = new Map(after.map(item => [String(item.id), item]));
      const ids = new Set([...beforeById.keys(), ...afterById.keys()]);
      const changed = [];
      let expectedById = null;
      if (options && Array.isArray(options.expectedSnapshot)) {
        validateList(options.expectedSnapshot);
        expectedById = new Map(options.expectedSnapshot.map(item => [String(item.id), item]));
      }
      for (const id of ids) {
        const prior = beforeById.get(id) || null, next = afterById.get(id) || null;
        if (canonical(prior) === canonical(next)) continue;
        const expectedItem = expectedById && (expectedById.get(id) || null);
        const isDefaultSeed = options && options.seedSnapshotIfEmpty === true && existingRows.length === 0 && prior === null && expectedItem !== null;
        if (expectedById && canonical(prior) !== canonical(expectedItem) && !isDefaultSeed) { try { t.abort(); } catch (_) {} throw new Error("stale_item_conflict:" + id); }
        const key = [uid, type, id];
        const pending = await requestResult(outbox.get(key));
        if (pending && !trackOutbox) { try { t.abort(); } catch (_) {} throw new Error("agenda_pending_mode_transition:" + id); }
        const existingRow = existingById.get(id);
        const versionKey = type + ":" + id;
        const operation = {
          uid, type, id,
          deleted: next === null,
          payload: next,
          baseVersion: pending ? pending.baseVersion : (Object.prototype.hasOwnProperty.call(meta.versions || {}, versionKey) ? meta.versions[versionKey] : null),
          localRevision: (pending ? Number(pending.localRevision || 0) : 0) + 1,
          updatedAt: Date.now()
        };
        if (pending && pending.conflict) operation.conflict = structuredClone(pending.conflict);
        if (next) agenda.put({ uid, type, id, payload: next, localRevision: Number(existingRow && existingRow.localRevision || 0) + 1 }); else agenda.delete(key);
        if (trackOutbox) { outbox.put(operation); changed.push(operation); }
      }
      metaStore.put(meta);
      await transactionDone(t);
      return { items: after, changed };
    }

    async function listAgendaOutbox(uid) {
      requireUid(uid);
      const t = tx([STORE_AGENDA_OUTBOX]);
      const rows = await requestResult(t.objectStore(STORE_AGENDA_OUTBOX).index("by_owner").getAll(uid));
      await transactionDone(t);
      return rows;
    }

    async function recordAgendaConflict(uid, type, idValue, localRevision, serverVersion, serverPayload) {
      requireUid(uid);
      const id = String(idValue);
      const t = tx([STORE_AGENDA_OUTBOX], "readwrite");
      const outbox = t.objectStore(STORE_AGENDA_OUTBOX), key = [uid, type, id];
      const current = await requestResult(outbox.get(key));
      const recorded = !!(current && Number(current.localRevision) === Number(localRevision));
      if (recorded) {
        current.conflict = { serverVersion: serverVersion === null ? null : Number(serverVersion), payload: serverPayload === undefined ? null : structuredClone(serverPayload) };
        outbox.put(current);
      }
      await transactionDone(t);
      return { recorded };
    }

    async function resolveAgendaConflict(uid, type, idValue, choice) {
      requireUid(uid);
      const id = String(idValue);
      if (choice !== "local" && choice !== "server") throw new TypeError("explicit_conflict_choice_required");
      const t = tx([STORE_AGENDA, STORE_AGENDA_OUTBOX, STORE_META], "readwrite");
      const agenda = t.objectStore(STORE_AGENDA), outbox = t.objectStore(STORE_AGENDA_OUTBOX), metaStore = t.objectStore(STORE_META);
      const key = [uid, type, id], current = await requestResult(outbox.get(key));
      if (!current || !current.conflict) { try { t.abort(); } catch (_) {} throw new Error("agenda_conflict_not_found"); }
      const conflict = current.conflict;
      const meta = await requestResult(metaStore.get(uid)) || { uid, versions: {} };
      meta.versions = meta.versions || {};
      if (conflict.serverVersion !== null && conflict.serverVersion !== undefined) meta.versions[type + ":" + id] = Number(conflict.serverVersion);
      if (choice === "server") {
        if (!conflict.payload || conflict.payload._deleted === true) agenda.delete(key);
        else agenda.put({ uid, type, id, payload: structuredClone(conflict.payload), localRevision: Number(current.localRevision || 0) + 1 });
        outbox.delete(key);
      } else {
        current.baseVersion = conflict.serverVersion;
        current.conflict = null;
        current.localRevision = Number(current.localRevision || 0) + 1;
        current.updatedAt = Date.now();
        outbox.put(current);
      }
      metaStore.put(meta);
      await transactionDone(t);
      return { choice, operation: choice === "local" ? current : null };
    }

    async function acknowledgeAgenda(uid, type, id, localRevision, serverVersion) {
      requireUid(uid);
      const t = tx([STORE_AGENDA_OUTBOX, STORE_META], "readwrite");
      const outbox = t.objectStore(STORE_AGENDA_OUTBOX), metaStore = t.objectStore(STORE_META);
      const key = [uid, type, String(id)];
      const current = await requestResult(outbox.get(key));
      let acknowledged = false;
      if (current && !current.conflict && Number(current.localRevision) === Number(localRevision)) {
        outbox.delete(key);
        acknowledged = true;
      } else if (current && !current.conflict && serverVersion !== undefined && serverVersion !== null) {
        // The sent revision landed, but a newer local edit exists. Rebase that edit
        // on the server version just acknowledged instead of manufacturing a stale CAS conflict.
        current.baseVersion = Number(serverVersion);
        outbox.put(current);
      }
      const meta = await requestResult(metaStore.get(uid)) || { uid, versions: {} };
      meta.versions = meta.versions || {};
      if (serverVersion !== undefined && serverVersion !== null) meta.versions[type + ":" + String(id)] = Number(serverVersion);
      metaStore.put(meta);
      await transactionDone(t);
      return { acknowledged };
    }

    async function writePreference(uid, key, value, expected) {
      requireUid(uid);
      if (typeof key !== "string" || !key) throw new TypeError("preference_key_required");
      const t = tx([STORE_PREFS, STORE_PREF_OUTBOX], "readwrite");
      const prefs = t.objectStore(STORE_PREFS), queue = t.objectStore(STORE_PREF_OUTBOX);
      const primaryKey = [uid, key];
      const previous = await requestResult(prefs.get(primaryKey));
      if (expected && (Boolean(previous) !== Boolean(expected.exists) || (expected.exists && canonical(previous.value) !== canonical(expected.value)))) {
        try { t.abort(); } catch (_) {}
        throw new Error("stale_preference_conflict:" + key);
      }
      const record = { uid, key, value: structuredClone(value), localRevision: Number(previous && previous.localRevision || 0) + 1, updatedAt: Date.now() };
      prefs.put(record);
      queue.put(record);
      await transactionDone(t);
      return record;
    }

    async function readPreference(uid, key) {
      requireUid(uid);
      const t = tx([STORE_PREFS]);
      const row = await requestResult(t.objectStore(STORE_PREFS).get([uid, key]));
      await transactionDone(t);
      return row ? structuredClone(row.value) : undefined;
    }

    async function listPreferenceOutbox(uid) {
      requireUid(uid);
      const t = tx([STORE_PREF_OUTBOX]);
      const rows = await requestResult(t.objectStore(STORE_PREF_OUTBOX).index("by_owner").getAll(uid));
      await transactionDone(t);
      return rows;
    }

    async function acknowledgePreference(uid, key, localRevision) {
      requireUid(uid);
      const t = tx([STORE_PREFS, STORE_PREF_OUTBOX], "readwrite");
      const prefs = t.objectStore(STORE_PREFS), queue = t.objectStore(STORE_PREF_OUTBOX), primaryKey = [uid, key];
      const current = await requestResult(prefs.get(primaryKey));
      const queued = await requestResult(queue.get(primaryKey));
      const acknowledged = !!(current && queued && Number(current.localRevision) === Number(localRevision) && Number(queued.localRevision) === Number(localRevision));
      if (acknowledged) queue.delete(primaryKey);
      await transactionDone(t);
      return { acknowledged };
    }

    async function setLegacyAgendaSnapshot(uid, type, list) {
      requireUid(uid);
      if (type !== "event" && type !== "task") throw new TypeError("invalid_agenda_type");
      validateList(list);
      const t=tx([STORE_AGENDA,STORE_AGENDA_OUTBOX,STORE_META],"readwrite");
      const agenda=t.objectStore(STORE_AGENDA), queue=t.objectStore(STORE_AGENDA_OUTBOX), metaStore=t.objectStore(STORE_META);
      const pending=await requestResult(queue.index("by_owner").getAll(uid));
      if (pending.some(row=>row.type===type)) { await transactionDone(t); return false; }
      const existing=await requestResult(agenda.index("by_owner_type").getAllKeys([uid,type]));
      existing.forEach(key=>agenda.delete(key));
      list.forEach(item=>agenda.put({uid,type,id:String(item.id),payload:structuredClone(item),localRevision:0}));
      const meta=await requestResult(metaStore.get(uid))||{uid,versions:{},initializedTypes:{}};meta.initializedTypes=meta.initializedTypes||{};meta.initializedTypes[type]=true;metaStore.put(meta);
      await transactionDone(t);
      return true;
    }

    async function importPendingAgenda(uid, operations) {
      requireUid(uid);
      if (!Array.isArray(operations)) throw new TypeError("agenda_operations_must_be_array");
      const t=tx([STORE_AGENDA,STORE_AGENDA_OUTBOX],"readwrite");
      const agenda=t.objectStore(STORE_AGENDA), outbox=t.objectStore(STORE_AGENDA_OUTBOX);
      let imported=0;
      for (const raw of operations) {
        if (!raw || !["event","task"].includes(raw.type) || raw.id === undefined || raw.id === null) { try { t.abort(); } catch (_) {} throw new TypeError("invalid_pending_agenda_operation"); }
        const id=String(raw.id), key=[uid,raw.type,id], existing=await requestResult(outbox.get(key));
        if (existing) continue;
        const payload=raw.payload===undefined?null:raw.payload;
        if (!raw.deleted && (!payload || String(payload.id)!==id)) { try { t.abort(); } catch (_) {} throw new TypeError("invalid_pending_agenda_payload"); }
        const operation={uid,type:raw.type,id,deleted:!!raw.deleted,payload:payload===null?null:structuredClone(payload),baseVersion:raw.baseVersion??null,localRevision:Math.max(1,Number(raw.localRevision||1)),updatedAt:Date.now()};
        if (raw.conflict) operation.conflict={serverVersion:raw.conflict.version??null,payload:raw.conflict.payload===undefined?null:structuredClone(raw.conflict.payload)};
        if (operation.deleted) agenda.delete(key); else agenda.put({uid,type:raw.type,id,payload:structuredClone(payload),localRevision:operation.localRevision});
        outbox.put(operation); imported++;
      }
      await transactionDone(t);
      return {imported};
    }

    async function importOwnedLocalSnapshot(uid, snapshot) {
      requireUid(uid);
      snapshot = snapshot || {};
      const t = tx([STORE_AGENDA, STORE_AGENDA_OUTBOX, STORE_PREFS, STORE_PREF_OUTBOX, STORE_META], "readwrite");
      const agenda = t.objectStore(STORE_AGENDA), agendaOutbox = t.objectStore(STORE_AGENDA_OUTBOX);
      const prefs = t.objectStore(STORE_PREFS), prefOutbox = t.objectStore(STORE_PREF_OUTBOX), metaStore=t.objectStore(STORE_META);
      const meta=await requestResult(metaStore.get(uid))||{uid,versions:{},initializedTypes:{}};meta.initializedTypes=meta.initializedTypes||{};
      const report = { agendaImported: 0, preferencesImported: 0 };
      for (const type of ["event", "task"]) {
        const list = snapshot[type] === undefined ? null : snapshot[type];
        if (list === null) continue;
        validateList(list);
        meta.initializedTypes[type]=true;
        const existing = await requestResult(agenda.index("by_owner_type").getAll([uid, type]));
        const pending = await requestResult(agendaOutbox.index("by_owner").getAll(uid));
        if (existing.length || pending.some(row => row.type === type)) continue;
        for (const item of list) {
          const id = String(item.id);
          agenda.put({ uid, type, id, payload: structuredClone(item), localRevision: 0 });
          report.agendaImported++;
        }
      }
      for (const [key, value] of Object.entries(snapshot.preferences || {})) {
        const primaryKey = [uid, key];
        const existing = await requestResult(prefs.get(primaryKey));
        const pending = await requestResult(prefOutbox.get(primaryKey));
        if (existing || pending) continue;
        prefs.put({ uid, key, value: structuredClone(value), localRevision: 0, updatedAt: Date.now() });
        report.preferencesImported++;
      }
      metaStore.put(meta);
      await transactionDone(t);
      return report;
    }

    async function listPreferences(uid) {
      requireUid(uid);
      const t=tx([STORE_PREFS]);
      const rows=await requestResult(t.objectStore(STORE_PREFS).index("by_owner").getAll(uid));
      await transactionDone(t);
      return rows;
    }

    async function hydrateRemotePreference(uid, key, value) {
      requireUid(uid);
      const t=tx([STORE_PREFS,STORE_PREF_OUTBOX],"readwrite");
      const prefs=t.objectStore(STORE_PREFS), queue=t.objectStore(STORE_PREF_OUTBOX), primaryKey=[uid,key];
      const pending=await requestResult(queue.get(primaryKey));
      if (pending) { await transactionDone(t); return false; }
      const current=await requestResult(prefs.get(primaryKey));
      prefs.put({uid,key,value:structuredClone(value),localRevision:Number(current&&current.localRevision||0),updatedAt:Date.now()});
      await transactionDone(t);
      return true;
    }

    async function snapshot(uid) {
      requireUid(uid);
      const t = tx([STORE_AGENDA, STORE_AGENDA_OUTBOX, STORE_PREFS, STORE_PREF_OUTBOX, STORE_META]);
      const [agenda, agendaOutbox, preferences, preferenceOutbox, meta] = await Promise.all([
        requestResult(t.objectStore(STORE_AGENDA).index("by_owner").getAll(uid)),
        requestResult(t.objectStore(STORE_AGENDA_OUTBOX).index("by_owner").getAll(uid)),
        requestResult(t.objectStore(STORE_PREFS).index("by_owner").getAll(uid)),
        requestResult(t.objectStore(STORE_PREF_OUTBOX).index("by_owner").getAll(uid)),
        requestResult(t.objectStore(STORE_META).get(uid))
      ]);
      await transactionDone(t);
      return { agenda, agendaOutbox, preferences, preferenceOutbox, meta: meta || null };
    }

    async function removeAccount(uid) {
      requireUid(uid);
      const stores = [STORE_AGENDA, STORE_AGENDA_OUTBOX, STORE_META, STORE_PREFS, STORE_PREF_OUTBOX];
      const t = tx(stores, "readwrite");
      for (const name of [STORE_AGENDA, STORE_AGENDA_OUTBOX, STORE_PREFS, STORE_PREF_OUTBOX]) {
        const store = t.objectStore(name), rows = await requestResult(store.index("by_owner").getAllKeys(uid));
        rows.forEach(key => store.delete(key));
      }
      t.objectStore(STORE_META).delete(uid);
      await transactionDone(t);
    }

    return { close, readAgendaList, readAgendaRecords, compareAndUpdateAgendaItem, ensureAgendaDefaults, mergeRemoteAgenda, setLegacyAgendaSnapshot, updateAgendaList, importOwnedLocalSnapshot, importPendingAgenda, listPreferences, hydrateRemotePreference, listAgendaOutbox, recordAgendaConflict, resolveAgendaConflict, acknowledgeAgenda, writePreference, readPreference, listPreferenceOutbox, acknowledgePreference, snapshot, removeAccount };
  }

  return { createLocalStore, DB_NAME, DB_VERSION };
});
