// 集計の計算(画面から独立。node でもテストできる)
// 記録の形は公開版と同じ: {id, ts, amount, cat, pay, kind, to?, memo?, deleted}
//   kind: expense(支払い) / charge(残高ありへのチャージ。to=チャージ先, pay=支払い元) / refund(返金・受け取り) / point(ポイント)
// 集計の基準(試作で比較する仮説。記録は書き換えない):
//   'buy'    買い物に使った額。チャージは数えず、残高払いを含める
//   'charge' チャージ時に計上(公開版と同じ)。チャージで数え、残高払いは計上済みの参考として別に出す

export const kindOf = e => ['charge', 'refund', 'point'].includes(e.kind) ? e.kind : 'expense';
export const chargeTo = e => e.to || 'ic';

export function calc(S) {
  const pays = id => S.payments.find(p => p.id === id);
  const isWallet = id => !!pays(id)?.transit;
  const wallets = () => S.payments.filter(p => p.transit);

  // 買い物に使った額(カテゴリ別)。カテゴリ予算はいつもこちらで判定する
  const buyAmount = e => {
    const k = kindOf(e);
    if (k === 'expense') return e.amount;
    if (k === 'refund') return -e.amount;
    return 0;
  };
  // チャージ時に計上する方式での、月合計への寄与(公開版の counted と同じ)
  const chargeAmount = e => {
    const k = kindOf(e);
    if (k === 'point') return 0;
    if (k === 'charge') return isWallet(chargeTo(e)) ? e.amount : 0;
    if (k === 'refund') return isWallet(e.pay) ? 0 : -e.amount;
    return isWallet(e.pay) ? 0 : e.amount;
  };
  const counted = (e, basis) => basis === 'charge' ? chargeAmount(e) : buyAmount(e);
  const usesWallet = e => kindOf(e) === 'expense' && isWallet(e.pay);

  // 月の集計。parts は「合計の内訳」(合計と同じ分母で割合を出す)
  function totals(entries, basis) {
    const buyByCat = {}, parts = {}, chargeBy = {}, walletUse = {};
    let all = 0, ref = 0;   // ref: チャージ時計上での「残高払い(計上済み)」の参考額
    for (const e of entries) {
      const k = kindOf(e), b = buyAmount(e), c = counted(e, basis);
      if (b) buyByCat[e.cat] = (buyByCat[e.cat] || 0) + b;
      if (k === 'charge') chargeBy[chargeTo(e)] = (chargeBy[chargeTo(e)] || 0) + e.amount;
      if (usesWallet(e)) walletUse[e.pay] = (walletUse[e.pay] || 0) + e.amount;
      all += c;
      if (c) { const key = k === 'charge' ? 'charge' : e.cat; parts[key] = (parts[key] || 0) + c; }
      if (basis === 'charge' && !c && (k === 'expense' || k === 'refund') && isWallet(e.pay)) ref += b;
    }
    return { all, parts, buyByCat, chargeBy, walletUse, ref };
  }

  // 残高 = 開始残高 + チャージ − 残高払い + 返金・ポイント。until より前の記録だけ数える
  function walletNet(es, id, until = Infinity) {
    let s = 0;
    for (const e of es) {
      if (e.deleted || e.ts >= until) continue;
      const k = kindOf(e);
      if (k === 'charge') { if (chargeTo(e) === id) s += e.amount; continue; }
      if (e.pay !== id) continue;
      s += k === 'expense' ? -e.amount : e.amount;
    }
    return s;
  }
  const balances = (all, until) => Object.fromEntries(wallets().map(w => [w.id, (S.walletStart?.[w.id] || 0) + walletNet(all, w.id, until)]));

  return { isWallet, wallets, buyAmount, chargeAmount, counted, usesWallet, totals, walletNet, balances };
}

// 予算の状態: '' / 'w'(80%以上) / 'f'(ちょうど100%) / 'x'(超過)
export const level = (spent, budget) => !budget ? '' : spent > budget ? 'x' : spent === budget ? 'f' : spent >= budget * 0.8 ? 'w' : '';
export const pct = (v, total) => total ? Math.round(v / total * 100) : 0;
