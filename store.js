import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';
// データ層。UI はこのインターフェースだけを使う。
// 端末内(IndexedDB)が正本。画面は端末内だけを読むので圏外でも即起動。
// Supabase が設定・ログイン済みなら、裏で送受信して端末間を同期する。
//   listEntries(fromTs, toTs) / addEntry(e) / updateEntry(e) / deleteEntry(id)
//   getSettings() / saveSettings(s) / exportAll() / importAll(data)
// エントリは同期しやすいよう uuid・updatedAt・論理削除(deleted)を持つ。

const DB_NAME = 'kakeibo';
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
  async listEntries(from, to) { return this._get('kb.entries', []).filter(e => !e.deleted && e.ts >= from && e.ts < to); }
  async allEntries() { return this._get('kb.entries', []); }
  async getEntry(id) { return this._get('kb.entries', []).find(e => e.id === id); }
  async putEntry(e) {
    const a = this._get('kb.entries', []); const i = a.findIndex(x => x.id === e.id);
    if (i >= 0) a[i] = e; else a.push(e);
    this._set('kb.entries', a); return e;
  }
  async getSettings() { return this._get('kb.settings', null); }
  async saveSettings(s) { this._set('kb.settings', s); return s; }
}

// ---- Supabase 同期 ----
// 表: entries(id, user_id, updated_at, data) / settings(user_id, updated_at, data)。行は本人だけが読める(RLS)。

const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const withTimeout = (p, ms = 10000) => Promise.race([p, new Promise((_, ng) => setTimeout(() => ng(new Error('timeout')), ms))]);
const ok = r => { if (r.error) throw r.error; return r.data; };

class Sync {
  constructor(local) { this.local = local; this.sb = null; this.user = null; this.failed = false; }
  get configured() { return !!(SUPABASE_URL && SUPABASE_ANON_KEY && globalThis.supabase?.createClient); }
  async init() {
    if (!this.configured) return;
    this.sb = globalThis.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: true } });
    // 起動を待たせない: ログイン済みかは端末に残っている情報で判断する。
    // getSession() はログインの期限が切れているとネットで更新を試み、圏外だと約25秒、電波が弱いと終わらないため、待たずに裏で行う
    try { this.user = JSON.parse(localStorage.getItem(this.sb.auth.storageKey) || 'null')?.user || null; } catch {}
    this.sb.auth.getSession().then(r => { if (r.data.session?.user) { this.user = r.data.session.user; this.onStatus?.(); } }).catch(() => {});
    // 圏外でログインの更新に失敗しただけ(セッションが空で届く)ではログアウト扱いにしない。ログアウトは SIGNED_OUT のときだけ
    this.sb.auth.onAuthStateChange((ev, session) => {
      if (session?.user) this.user = session.user; else if (ev === 'SIGNED_OUT') this.user = null;
      this.onStatus?.();
    });
  }
  get outbox() { return ls.get('kb.outbox', []); }
  mark(ids) { this.markAll(ids); this.flush(); }
  markAll(ids) { const o = new Set(this.outbox); ids.forEach(i => o.add(i)); ls.set('kb.outbox', [...o]); this.onStatus?.(); }
  get pending() { return this.outbox.length + (ls.get('kb.settingsDirty', false) ? 1 : 0); }
  get state() {
    if (!this.configured) return 'off';
    if (!this.user) return 'login';
    return this.failed ? 'error' : this.pending ? 'sending' : 'ok';
  }
  // 端末の変更を送る
  flush() {
    if (!this.sb || !this.user) return Promise.resolve();
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      await 0;   // 送る物が無くても必ず非同期にする(running が残り続けないように)
      do {
        this.again = false;
        try {
          const ids = this.outbox;
          if (ids.length) {
            const rows = (await Promise.all(ids.map(id => this.local.getEntry(id)))).filter(Boolean)
              .map(e => ({ id: e.id, updated_at: e.updatedAt || 0, data: e }));
            for (let i = 0; i < rows.length; i += 200) ok(await withTimeout(this.sb.from('entries').upsert(rows.slice(i, i + 200))));
            ls.set('kb.outbox', this.outbox.filter(i => !ids.includes(i)));
          }
          if (ls.get('kb.settingsDirty', false)) {
            const s = await this.local.getSettings();
            if (s) ok(await withTimeout(this.sb.from('settings').upsert({ updated_at: s.updatedAt || Date.now(), data: s })));
            ls.set('kb.settingsDirty', false);
          }
          this.failed = false;
        } catch (err) { this.failed = true; this.lastError = String(err?.message || err); }
        this.onStatus?.();
      } while (this.again && !this.failed);
      this.running = null;
      if (this.failed) { clearTimeout(this.t); this.t = setTimeout(() => this.flush(), 30000); }
    })();
    return this.running;
  }
  // 他の端末の変更を取り込む。変わったら true
  async pull() {
    if (!this.sb || !this.user) return false;
    const since = ls.get('kb.pulledAt', 0), started = Date.now();
    let changed = false;
    try {
      const pend = new Set(this.outbox);
      for (let from = 0; ; from += 1000) {
        const rows = ok(await withTimeout(this.sb.from('entries').select('data,updated_at').gt('updated_at', since - 600000).order('updated_at').range(from, from + 999)));
        for (const r of rows) {
          const e = r.data, cur = await this.local.getEntry(e.id);
          if (pend.has(e.id) && cur && (cur.updatedAt || 0) >= (e.updatedAt || 0)) continue;
          if (!cur || (cur.updatedAt || 0) < (e.updatedAt || 0)) { await this.local.putEntry(e); changed = true; }
        }
        if (rows.length < 1000) break;
      }
      const st = ok(await withTimeout(this.sb.from('settings').select('data,updated_at').maybeSingle()));
      const mine = await this.local.getSettings();
      if (st && !ls.get('kb.settingsDirty', false) && (!mine || (mine.updatedAt || 0) < st.updated_at)) { await this.local.saveSettings(st.data); changed = true; }
      ls.set('kb.pulledAt', started);
      this.failed = false;
    } catch (err) { this.failed = true; this.lastError = String(err?.message || err); }
    this.onStatus?.();
    return changed;
  }
  async signIn(email, password) {
    ok(await this.sb.auth.signInWithPassword({ email, password }));
    await this.firstSync();
  }
  async signUp(email, password) {
    const d = ok(await this.sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin + location.pathname } }));
    if (d.session) await this.firstSync();
    return !!d.session;   // false: 確認メールのリンクを押してからログイン
  }
  async signOut() { await this.sb.auth.signOut(); this.user = null; ls.set('kb.pulledAt', 0); this.onStatus?.(); }
  // ログイン直後: この端末の記録を全部送り、相手側の記録を全部取り込む
  async firstSync() {
    this.user = (await this.sb.auth.getSession()).data.session?.user || null;
    ls.set('kb.pulledAt', 0);
    this.markAll((await this.local.allEntries()).map(e => e.id));
    await this.pull();
    if ((await this.local.getSettings()) && !ls.get('kb.settingsDirty', false)) {
      const st = ok(await this.sb.from('settings').select('updated_at').maybeSingle());
      if (!st) ls.set('kb.settingsDirty', true);   // クラウドに設定が無ければこの端末の設定を送る
    }
    await this.flush();
  }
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
    ls.set('kb.settingsDirty', true); this.sync.flush();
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
