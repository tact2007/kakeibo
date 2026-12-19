// 試作用の保存先。公開版(DB名 'kakeibo'、localStorage 'kb.*')とは名前を分け、同期もしない。
// IndexedDB が使えなければ localStorage('kbp.*')、それも駄目ならメモリ。
const DB_NAME = 'kakeibo-proto';
const req = r => new Promise((ok, ng) => { r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error); });
export const uid = () => crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2);

class Idb {
  async open() {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore('entries', { keyPath: 'id' }).createIndex('ts', 'ts');
      db.createObjectStore('kv');
    };
    this.db = await req(r);
    return this;
  }
  os(n, m = 'readonly') { return this.db.transaction(n, m).objectStore(n); }
  all() { return req(this.os('entries').getAll()); }
  put(e) { return req(this.os('entries', 'readwrite').put(e)).then(() => e); }
  clear() { return Promise.all([req(this.os('entries', 'readwrite').clear()), req(this.os('kv', 'readwrite').clear())]); }
  getS() { return req(this.os('kv').get('settings')); }
  putS(s) { return req(this.os('kv', 'readwrite').put(s, 'settings')); }
}
class Local {
  constructor() { this.mem = {}; try { localStorage.setItem('kbp._', '1'); this.ls = localStorage; } catch { this.ls = null; } }
  async open() { return this; }
  g(k, d) { try { const v = this.ls ? this.ls.getItem(k) : this.mem[k]; return v ? JSON.parse(v) : d; } catch { return d; } }
  s(k, v) { const t = JSON.stringify(v); if (this.ls) this.ls.setItem(k, t); else this.mem[k] = t; }
  async all() { return this.g('kbp.entries', []); }
  async put(e) { const a = this.g('kbp.entries', []), i = a.findIndex(x => x.id === e.id); i >= 0 ? a[i] = e : a.push(e); this.s('kbp.entries', a); return e; }
  async clear() { this.s('kbp.entries', []); this.s('kbp.settings', null); }
  async getS() { return this.g('kbp.settings', null); }
  async putS(v) { this.s('kbp.settings', v); }
}

export class Store {
  async init() {
    try { this.b = await new Idb().open(); this.kind = 'この端末(試作用 IndexedDB)'; }
    catch { this.b = await new Local().open(); this.kind = this.b.ls ? 'この端末(試作用 localStorage)' : 'メモリ(再読み込みで消えます)'; }
    return this;
  }
  async allEntries() { return this.b.all(); }
  async listEntries(from, to) { return (await this.b.all()).filter(e => !e.deleted && e.ts >= from && e.ts < to); }
  addEntry(e) { const now = Date.now(); return this.b.put({ id: uid(), createdAt: now, updatedAt: now, deleted: false, ...e }); }
  updateEntry(e) { return this.b.put({ ...e, updatedAt: Date.now() }); }
  deleteEntry(e) { return this.b.put({ ...e, deleted: true, updatedAt: Date.now() }); }
  restoreEntry(e) { return this.b.put({ ...e, deleted: false, updatedAt: Date.now() }); }
  getSettings() { return this.b.getS(); }
  saveSettings(s) { s.updatedAt = Date.now(); return this.b.putS(s); }
  clearAll() { return this.b.clear(); }
}
