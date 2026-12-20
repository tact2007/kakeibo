// 試作2: 公開版と保存先を分ける(IndexedDB 'kakeibo-proto2' / localStorage 'kbp2.*')。同期はしない。
// データ層。UI はこのインターフェースだけを使う。
// 端末内(IndexedDB)が正本。画面は端末内だけを読むので圏外でも即起動。
// Supabase が設定・ログイン済みなら、裏で送受信して端末間を同期する。
//   listEntries(fromTs, toTs) / addEntry(e) / updateEntry(e) / deleteEntry(id)
//   getSettings() / saveSettings(s) / exportAll() / importAll(data)
// エントリは同期しやすいよう uuid・updatedAt・論理削除(deleted)を持つ。

const DB_NAME = 'kakeibo-proto2';
const DB_VER = 1;

function req(r) {
  return new Promise((ok, ng) => { r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error); });
}

export const uid = () =>
  (crypto.randomUUID ? crypto.randomUUID() :
    'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2));

class IdbStore {
  async open() {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('entries')) {
        const s = db.createObjectStore('entries', { keyPath: 'id' });
        s.createIndex('ts', 'ts');
      }
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    this.db = await req(r);
    return this;
  }
  tx(name, mode = 'readonly') { return this.db.transaction(name, mode).objectStore(name); }
  async listEntries(from, to) {
    const all = await req(this.tx('entries').index('ts').getAll(IDBKeyRange.bound(from, to, false, true)));
    return all.filter(e => !e.deleted);
  }
  async allEntries() { return req(this.tx('entries').getAll()); }
  async getEntry(id) { return req(this.tx('entries').get(id)); }
  async putEntry(e) { await req(this.tx('entries', 'readwrite').put(e)); return e; }
  async getSettings() { return req(this.tx('kv').get('settings')); }
  async saveSettings(s) { await req(this.tx('kv', 'readwrite').put(s, 'settings')); return s; }
}

// IndexedDB が使えない環境用(プレビュー等)。localStorage、それも駄目ならメモリ。
class LocalStore {
  constructor() {
    this.mem = {};
    try { localStorage.setItem('_t', '1'); localStorage.removeItem('_t'); this.ls = localStorage; } catch { this.ls = null; }
  }
  async open() { return this; }
  _get(k, d) { try { const v = this.ls ? this.ls.getItem(k) : this.mem[k]; return v ? JSON.parse(v) : d; } catch { return d; } }
  _set(k, v) { const s = JSON.stringify(v); if (this.ls) this.ls.setItem(k, s); else this.mem[k] = s; }
  async listEntries(from, to) { return this._get('kbp2.entries', []).filter(e => !e.deleted && e.ts >= from && e.ts < to); }
  async allEntries() { return this._get('kbp2.entries', []); }
  async getEntry(id) { return this._get('kbp2.entries', []).find(e => e.id === id); }
  async putEntry(e) {
    const a = this._get('kbp2.entries', []); const i = a.findIndex(x => x.id === e.id);
    if (i >= 0) a[i] = e; else a.push(e);
    this._set('kbp2.entries', a); return e;
  }
  async getSettings() { return this._get('kbp2.settings', null); }
  async saveSettings(s) { this._set('kbp2.settings', s); return s; }
}

// ---- Supabase 同期 ----
// 表: entries(id, user_id, updated_at, data) / settings(user_id, updated_at, data)。行は本人だけが読める(RLS)。

const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const withTimeout = (p, ms = 10000) => Promise.race([p, new Promise((_, ng) => setTimeout(() => ng(new Error('timeout')), ms))]);
const ok = r => { if (r.error) throw r.error; return r.data; };

class Sync {   // 試作では同期しない(公開版の Supabase には一切つながない)
  constructor(local) { this.local = local; this.user = null; this.failed = false; }
  get configured() { return false; }
  async init() {}
  mark() {} markAll() {}
  get pending() { return 0; }
  get state() { return 'off'; }
  flush() { return Promise.resolve(); }
  async pull() { return false; }
}

export class Store {
  async init() {
    try { this.b = await new IdbStore().open(); this.kind = 'この端末（IndexedDB）'; }
    catch { this.b = await new LocalStore().open(); this.kind = this.b.ls ? 'この端末（localStorage）' : 'メモリ(保存されません)'; }
    try { if (navigator.storage?.persist) this.persisted = await navigator.storage.persist(); } catch {}
    this.sync = new Sync(this.b);
    await this.sync.init();
    if (this.sync.user) this.refresh();
    addEventListener('online', () => this.refresh());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.refresh(); });
    return this;
  }
  set onChange(f) { this._onChange = f; }
  set onStatus(f) { this.sync.onStatus = f; }
  get pending() { return this.sync.pending; }
  // 送受信(画面は待たせない)
  async refresh() {
    await this.sync.flush();
    if (await this.sync.pull()) this._onChange?.();
  }
  retry() { return this.refresh(); }
  listEntries(from, to) { return this.b.listEntries(from, to); }
  async _put(e) { await this.b.putEntry(e); this.sync.mark([e.id]); return e; }
  addEntry(e) {
    const now = Date.now();
    return this._put({ id: uid(), createdAt: now, updatedAt: now, deleted: false, ...e });
  }
  // まとめて記録(CSV 取り込み)。同期の送信も1回にまとめる
  async addEntries(list) {
    const now = Date.now(), out = [];
    for (const e of list) { const x = { id: uid(), createdAt: now, updatedAt: now, deleted: false, ...e }; await this.b.putEntry(x); out.push(x); }
    this.sync.mark(out.map(x => x.id));
    return out;
  }
  allEntries() { return this.b.allEntries(); }
  updateEntry(e) { return this._put({ ...e, updatedAt: Date.now() }); }
  deleteEntry(e) { return this._put({ ...e, deleted: true, updatedAt: Date.now() }); }
  restoreEntry(e) { return this._put({ ...e, deleted: false, updatedAt: Date.now() }); }
  getSettings() { return this.b.getSettings(); }
  async saveSettings(s) {
    s.updatedAt = Date.now();
    await this.b.saveSettings(s);
    ls.set('kbp2.settingsDirty', true); this.sync.flush();
    return s;
  }
  async exportAll() {
    return { app: 'kakeibo', version: 1, exportedAt: new Date().toISOString(),
      settings: await this.b.getSettings(), entries: await this.b.allEntries() };
  }
  // 同じ id は updatedAt が新しい方を残す
  async importAll(data) {
    if (!data || data.app !== 'kakeibo' || !Array.isArray(data.entries)) throw new Error('形式が違います');
    const cur = new Map((await this.b.allEntries()).map(e => [e.id, e]));
    const todo = data.entries.filter(e => { const c = cur.get(e.id); return !c || (e.updatedAt || 0) > (c.updatedAt || 0); });
    for (const e of todo) await this.b.putEntry(e);
    this.sync.mark(todo.map(e => e.id));
    if (data.settings) await this.saveSettings(data.settings);
    return todo.length;
  }
}
