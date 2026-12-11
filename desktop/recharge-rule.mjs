export function creditMultiplier(rule) {
  if (rule?.kind === 'standard') return 1
  if (Number.isFinite(rule?.value)) {
    if (rule.kind === 'multiplier' && rule.value > 0) return rule.value
    if (rule.kind === 'rebate' && rule.value >= 0) return 1 + rule.value / 100
  }
  throw Error('请填写有效的充值倍率或钱包返利比例。')
}

// paid is RMB. faceRate is RMB per unit of wallet face value, before rebates.
export function rechargeCredit(paid, rule, faceRate) {
  if (!Number.isFinite(paid) || paid <= 0 || !Number.isFinite(faceRate) || faceRate <= 0) return null
  let multiplier
  try { multiplier = creditMultiplier(rule) } catch { return null }
  const credit = paid * multiplier / faceRate
  return Number.isFinite(credit) && credit > 0 ? Number(credit.toPrecision(15)) : null
}

export function settleWallet(wallet, recharge = wallet.recharge) {
  const { opening, balance, resumeAdjustment = 0 } = wallet
  let topUp = wallet.topUp ?? 0
  const openingRate = wallet.openingRate ?? wallet.rate
  let cashPaid = wallet.paid ?? (topUp === 0 ? 0 : topUp * openingRate)
  const estimatedCash = topUp > 0 && (wallet.estimatedPaid ?? (wallet.paid == null))
  if (recharge) {
    const credit = rechargeCredit(recharge.paid, recharge.rule, wallet.faceRate)
    if (credit === null) throw Error('请核对实付金额和充值设置。')
    cashPaid = Number((cashPaid + recharge.paid).toPrecision(15))
    topUp = Number((topUp + credit).toPrecision(15))
  }
  // Historical rows store the unit cost directly. For new rows, pool the
  // opening inventory and cash paid today before valuing net consumption.
  const stock = Math.max(0, opening ?? 0)
  const quantity = stock + topUp
  const rate = (wallet.openingRate != null || recharge) && quantity > 0
    ? (stock * openingRate + cashPaid) / quantity : openingRate
  const cost = opening == null || balance == null || !(rate > 0) ? null :
    (opening + topUp - balance + resumeAdjustment) * rate
  return { cashPaid, topUp, estimatedCash, rate, cost }
}

// revenue, cashPaid, cost and profit are RMB. opening, balance and topUp are
// wallet units. A caller may supply an additional recharge { paid, rule } if
// balance already includes it. Pass complete=false for a partial time window.
export function calculateProfitAndSpend(revenue, wallets, complete = true) {
  let cashPaid = 0, cost = 0, estimatedCash = false
  const entries = []
  for (const wallet of wallets) {
    const settled = settleWallet(wallet)
    cashPaid += settled.cashPaid
    estimatedCash ||= settled.estimatedCash
    const awaitingBalance = wallet.pendingTopUpAt != null
    const observedCost = awaitingBalance ? wallet.costBeforeTopUp : settled.cost
    const value = Number.isFinite(observedCost) ? observedCost : null
    if (awaitingBalance || value == null) complete = false
    if (value != null) cost += value
    const { recharge, ...entry } = wallet
    if (recharge) {
      entry.openingRate ??= entry.rate
      entry.paid = settled.cashPaid
      entry.estimatedPaid = settled.estimatedCash
    }
    entries.push({ ...entry, topUp: settled.topUp, cashPaid: settled.cashPaid, estimatedCash: settled.estimatedCash, rate: settled.rate, value, awaitingBalance })
  }
  return { cashPaid, estimatedCash, cost, profit: complete && Number.isFinite(revenue) ? revenue - cost : null, wallets: entries }
}
