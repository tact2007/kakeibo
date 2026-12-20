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
  // 予定は kv の 'plans' に置く(entries には入れない)。旧版(1.13.0 まで)は kv の 'settings' しか読まないので、予定が実績に混ざらない。
  // DB の版は上げない(上げると旧版に戻したときに開けなくなる)
  async allPlans() { return (await req(this.tx('kv').get('plans'))) || []; }
  async putPlan(p) {
    const t = this.db.transaction('kv', 'readwrite'), s = t.objectStore('kv');
    const all = (await req(s.get('plans'))) || [], i = all.findIndex(x => x.id === p.id);
    if (i >= 0) all[i] = p; else all.push(p);
    s.put(all, 'plans');
    await new Promise((ok, ng) => { t.oncomplete = ok; t.onerror = t.onabort = () => ng(t.error); });
    return p;
  }
  // 予定の更新と実績の作成/削除を1つのトランザクションで行う(片方だけ成功しない)。
  // fn(予定, 同じ id の実績) が {plan, entry} を返す。null なら何もしない
  async planTx(id, fn) {
    const t = this.db.transaction(['kv', 'entries'], 'readwrite'), kv = t.objectStore('kv'), es = t.objectStore('entries');
    const all = (await req(kv.get('plans'))) || [], i = all.findIndex(x => x.id === id);
    const r = i < 0 ? null : fn(all[i], await req(es.get(id)));
    if (r) { all[i] = r.plan; kv.put(all, 'plans'); if (r.entry) es.put(r.entry); }
    await new Promise((ok, ng) => { t.oncomplete = ok; t.onerror = t.onabort = () => ng(t.error); });
    return r;
  }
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
  async allPlans() { return this._get('kb.plans', []); }
  async putPlan(p) {
    const a = this._get('kb.plans', []); const i = a.findIndex(x => x.id === p.id);
    if (i >= 0) a[i] = p; else a.push(p);
    this._set('kb.plans', a); return p;
  }
  async planTx(id, fn) {
    const a = this._get('kb.plans', []), i = a.findIndex(x => x.id === id);
    const r = i < 0 ? null : fn(a[i], await this.getEntry(id));
    if (r) { if (r.entry) await this.putEntry(r.entry); a[i] = r.plan; this._set('kb.plans', a); }
    return r;
  }
}

// 予定同士の突き合わせ(同期・読み込み)。基本は新しい方。ただし「支払い済み」は、相手がその確定を
// 知らずに延期・取消・変更しただけなら上書きさせない(確定を巻き戻さない)。確定の取り消し(undoneAt)は通す。
// 戻り値: { keep: 残す方, conflict: 黙って捨てた変更があったか }
export function mergePlan(cur, inc) {
  if (!cur) return { keep: inc, conflict: false };
  const newer = (inc.updatedAt || 0) > (cur.updatedAt || 0) ? inc : cur, older = newer === inc ? cur : inc;
  if (older.status === 'done' && newer.status !== 'done' && !((newer.undoneAt || 0) >= (older.confirmedAt || 0)))
    return { keep: older, conflict: true };
  // 両方とも支払い済みで、紐付けた実績が違う(別の端末でそれぞれ確定した)
  const conflict = cur.status === 'done' && inc.status === 'done' && cur.entryId !== inc.entryId;
  return { keep: newer, conflict };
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
  constructor(local) { this.local = local; this.sb = null; this.user = null; this.failed = false; this.planErr = null; }
  // 予定の同期は設定で予定を使う端末だけ。表 plans が無い・失敗しても、実績の同期は止めない
  get plansOn() { try { return localStorage.getItem('kb.plans') === '1'; } catch { return false; } }
  get planOutbox() { return ls.get('kb.planOutbox', []); }
  markPlans(ids) { const o = new Set(this.planOutbox); ids.forEach(i => o.add(i)); ls.set('kb.planOutbox', [...o]); this.flush(); }
  async flushPlans() {
    const ids = this.planOutbox; if (!ids.length) return;
    const all = new Map((await this.local.allPlans()).map(p => [p.id, p]));
    const rows = ids.map(id => all.get(id)).filter(Boolean).map(p => ({ id: p.id, updated_at: p.updatedAt || 0, data: p }));
    for (let i = 0; i < rows.length; i += 200) ok(await withTimeout(this.sb.from('plans').upsert(rows.slice(i, i + 200))));
    ls.set('kb.planOutbox', this.planOutbox.filter(i => !ids.includes(i)));
  }
  async pullPlans() {
    const since = ls.get('kb.plansPulledAt', 0), started = Date.now();
    let changed = false;
    for (let from = 0; ; from += 1000) {
      const rows = ok(await withTimeout(this.sb.from('plans').select('data,updated_at').gt('updated_at', since - 600000).order('updated_at').range(from, from + 999)));
      const mine = new Map((await this.local.allPlans()).map(p => [p.id, p]));
      for (const r of rows) {
        const cur = mine.get(r.data.id), m = mergePlan(cur, r.data);
        if (m.conflict) this.onPlanConflict?.(m.keep);
        if (m.keep !== cur && JSON.stringify(m.keep) !== JSON.stringify(cur)) { await this.local.putPlan(m.keep); changed = true; }
        if (m.keep !== r.data && (m.keep.updatedAt || 0) <= (r.data.updatedAt || 0)) {
          // 確定を守った: サーバーにも確定を送り直す(新しい時刻で)
          const fix = { ...m.keep, updatedAt: Date.now() }; await this.local.putPlan(fix); this.markPlans([fix.id]);
        }
      }
      if (rows.length < 1000) break;
    }
    ls.set('kb.plansPulledAt', started);
    return changed;
  }
  async syncPlans(dir) {
    if (!this.plansOn || !this.sb || !this.user) return false;
    try { const c = dir === 'push' ? await this.flushPlans() : await this.pullPlans(); this.planErr = null; return c; }
    catch (err) { const m = String(err?.message || err); this.planErr = /plans|PGRST205|42P01|relation/.test(m) ? 'notable' : m; return false; }
  }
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
          await this.syncPlans('push');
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
      if (await this.syncPlans('pull')) changed = true;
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
  async signOut() { await this.sb.auth.signOut(); this.user = null; ls.set('kb.pulledAt', 0); ls.set('kb.plansPulledAt', 0); this.onStatus?.(); }
  // ログイン直後: この端末の記録を全部送り、相手側の記録を全部取り込む
  async firstSync() {
    this.user = (await this.sb.auth.getSession()).data.session?.user || null;
    ls.set('kb.pulledAt', 0); ls.set('kb.plansPulledAt', 0);
    this.markAll((await this.local.allEntries()).map(e => e.id));
    if (this.plansOn) ls.set('kb.planOutbox', (await this.local.allPlans()).map(p => p.id));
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
  // ---- 予定(実績とは別に保存) ----
  // 予定: {id, ts, kind, cat, amount, pay, to?, memo?, status: 'plan'|'done'|'cancelled', entryId?, confirmedAt?, undoneAt?, createdAt, updatedAt}
  // 確定すると、同じ id の実績を1件だけ作る(2台で同時に確定しても実績は同じ id なので1件)
  allPlans() { return this.b.allPlans(); }
  async listPlans() {
    const act = (await this.b.allPlans()).filter(p => p.status === 'plan');
    // 別の端末で確定された実績(同じ id)がもう届いているのに、予定がまだ残っている(予定の同期が遅れた・行き違い)なら、確定済みとして扱う
    const out = [];
    for (const p of act) {
      const e = await this.b.getEntry(p.id);
      if (e && !e.deleted) { const d = await this._putPlan({ ...p, status: 'done', entryId: p.id, confirmedAt: e.createdAt || e.updatedAt || Date.now(), updatedAt: Date.now() }); this.sync.onPlanConflict?.(d); }
      else out.push(p);
    }
    return out.sort((x, y) => x.ts - y.ts);
  }
  async _putPlan(p) { await this.b.putPlan(p); this.sync.markPlans([p.id]); return p; }
  addPlan(p) { const now = Date.now(); return this._putPlan({ id: uid(), createdAt: now, updatedAt: now, ...p, status: 'plan' }); }
  async updatePlan(p) {
    const cur = (await this.b.allPlans()).find(x => x.id === p.id);
    if (!cur || cur.status !== 'plan') return false;   // ほかで確定・取消済み(保存の失敗とは区別する)
    return this._putPlan({ ...cur, ...p, status: 'plan', updatedAt: Date.now() });
  }
  async cancelPlan(id) {
    const cur = (await this.b.allPlans()).find(x => x.id === id);
    if (!cur || cur.status !== 'plan') return false;
    return this._putPlan({ ...cur, status: 'cancelled', updatedAt: Date.now() });
  }
  async restorePlan(id) {   // 取消の取り消し
    const cur = (await this.b.allPlans()).find(x => x.id === id);
    if (!cur || cur.status !== 'cancelled') return false;
    return this._putPlan({ ...cur, status: 'plan', updatedAt: Date.now() });
  }
  // 支払い済みにする: 予定を done にし、同じ id の実績を作る。すでに確定済みなら null(二重に作らない)
  async confirmPlan(id, { ts, amount, pay }) {
    const now = Date.now();
    const r = await this.b.planTx(id, (p, ex) => {
      if (p.status !== 'plan') return null;
      const { status, entryId, confirmedAt, undoneAt, createdAt, updatedAt, ...body } = p;
      const entry = { ...body, ts, amount, pay, id, createdAt: ex?.createdAt || now, updatedAt: now, deleted: false };
      return { plan: { ...p, ts: p.ts, status: 'done', entryId: id, confirmedAt: now, updatedAt: now }, entry };
    });
    if (r) { this.sync.markAll([id]); this.sync.markPlans([id]); }
    return r || false;
  }
  // すでに入力した実績と紐付ける(新しい実績は作らない)
  async linkPlan(id, entryId) {
    const now = Date.now();
    const r = await this.b.planTx(id, p => p.status !== 'plan' ? null : { plan: { ...p, status: 'done', entryId, confirmedAt: now, updatedAt: now } });
    if (r) this.sync.markPlans([id]);
    return r || false;
  }
  // 確定の取り消し: 予定に戻し、確定で作った実績は削除の印(紐付けだけなら実績はそのまま)
  async undoConfirm(id) {
    const now = Date.now();
    const r = await this.b.planTx(id, (p, ex) => p.status !== 'done' ? null :
      { plan: { ...p, status: 'plan', entryId: undefined, undoneAt: now, updatedAt: now }, entry: p.entryId === id && ex ? { ...ex, deleted: true, updatedAt: now } : null });
    if (r) { if (r.entry) this.sync.markAll([id]); this.sync.markPlans([id]); }
    return r || false;
  }
  getSettings() { return this.b.getSettings(); }
  async saveSettings(s) {
    s.updatedAt = Date.now();
    await this.b.saveSettings(s);
    ls.set('kb.settingsDirty', true); this.sync.flush();
    return s;
  }
  async exportAll() {
    return { app: 'kakeibo', version: 1, exportedAt: new Date().toISOString(),
      settings: await this.b.getSettings(), entries: await this.b.allEntries(),
      // 予定は entries とは別の配列。旧版の読み込みは entries しか見ないので、予定を実績として読まない
      plans: await this.b.allPlans() };
  }
  // 同じ id は updatedAt が新しい方を残す
  async importAll(data) {
    if (!data || data.app !== 'kakeibo' || !Array.isArray(data.entries)) throw new Error('形式が違います');
    const cur = new Map((await this.b.allEntries()).map(e => [e.id, e]));
    const todo = data.entries.filter(e => { const c = cur.get(e.id); return !c || (e.updatedAt || 0) > (c.updatedAt || 0); });
    for (const e of todo) await this.b.putEntry(e);
    this.sync.mark(todo.map(e => e.id));
    if (data.settings) await this.saveSettings(data.settings);
    let np = 0;
    if (Array.isArray(data.plans)) {
      const mine = new Map((await this.b.allPlans()).map(p => [p.id, p]));
      for (const p of data.plans) {
        if (!p?.id) continue;
        const m = mergePlan(mine.get(p.id), p);
        if (m.keep !== mine.get(p.id)) { await this.b.putPlan(m.keep); this.sync.markPlans([p.id]); np++; }
      }
    }
    this.lastImportPlans = np;
    return todo.length;
  }
}
