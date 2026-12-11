import { siteIdentity } from './config-transfer.mjs'
import { retiredOn } from './site-activity.mjs'
import { dayKey } from './new-api.mjs'
import { calculateProfitAndSpend, creditMultiplier, settleWallet } from './recharge-rule.mjs'

// Days settled before the switch retain their original accounting method.
export const balanceAccountingStart = '2026-12-01'

function midnight(day, offset = 0) {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d + offset).getTime()
}

export function ledgerWalletKey(site) {
  return site.provider === 'sub2api' ? JSON.stringify([site.origin, 'wallet', site.walletGroup || '']) :
    JSON.stringify([siteIdentity(site), site.unit, site.balanceScope ?? ''])
}

function wallets(sites, day) {
  const groups = new Map()
  for (const s of sites) {
    if (retiredOn(s, day)) continue
    const shared = s.provider === 'sub2api'
    const key = ledgerWalletKey(s)
    const g = groups.get(key) ?? { name: s.name, unit: s.unit, sample: null, quote: null }
    groups.set(key, g)
    if (shared && s.balanceKind !== 'wallet') continue
    if (s.autoUsd && (!g.quote || s.checked > g.quote.checked)) g.quote = s
    if (Number.isFinite(s.balance) && s.checked > 0 && (!g.sample || s.checked > g.sample.checked)) {
      g.sample = s
      g.name = s.name
    }
  }
  return groups
}

function updateCost(c) {
  const { cost, rate } = settleWallet(c)
  c.rate = rate
  c.value = cost
}

export function captureBalances(row, sites, day, at, yesterday, rules = {}) {
  const start = midnight(day), window = (row.minutes ?? 15) * 60000
  const groups = wallets(sites, day)
  const first = row.balanceSince == null
  if (first) {
    const priorBoundary = Object.values(yesterday?.costs ?? {}).some(c =>
      yesterday.balanceSince != null && !c.inactive && Math.abs(start - c.at) <= window)
    row.balanceSince = priorBoundary || at - start <= window ? start : at
    row.costs = {}
    row.revenue = null
  }
  for (const [key, g] of groups) {
    const s = g.sample
    const c = row.costs[key] ??= { name: g.name, unit: g.unit, opening: null, balance: null, value: null,
      topUp: 0, increases: 0, expectedFrom: first ? row.balanceSince : at }
    if (c.inactive && c.opening != null) c.resumePending = true
    c.inactive = false
    if (!s) { c.unread = true; continue }
    const quote = g.quote ?? s
    const originalMultiplier = 1 + (s.custom?.topUpBonusPercent ?? 0) / 100
    c.rule = rules[key] ?? (originalMultiplier === 1 ? { kind: 'standard' } : { kind: 'rebate', value: s.custom.topUpBonusPercent })
    c.multiplier = creditMultiplier(c.rule)
    // Raw wallet quantities remain the identity and unit used for reconciliation.
    c.faceUnit ??= quote.autoUsd ? s.unit : quote.billing?.unit ?? 'CNY'
    c.displayInRmb ??= !!quote.autoUsd
    if (c.opening != null && c.faceRate == null) {
      c.faceRate = c.rate * originalMultiplier
      c.openingRate = c.rate
    }
    c.unread = s.health !== 'ok' || !!s.paused
    if (s.checked < c.expectedFrom - window || s.checked > at || s.checked <= (c.at ?? 0)) continue
    if (c.opening == null) {
      const prev = yesterday?.balanceSince != null && yesterday.costs[key]
      const carry = prev && !prev.inactive && prev.balance != null && prev.unit === s.unit &&
        c.expectedFrom === start && Math.abs(start - prev.at) <= window
      const rate = quote.autoUsd ? quote.usdPerUnit * (quote.usdRate ?? quote.fallbackRate) : quote.billing?.rmbRate ?? 1
      c.faceRate = rate
      c.carry = !!carry
      c.openingRate = carry ? prev.rate : rate / c.multiplier
      c.rate = c.openingRate
      if (!(c.rate > 0 && Number.isFinite(c.rate))) { c.unread = true; continue }
      c.opening = carry ? prev.balance : s.balance
      c.balance = c.opening
      c.since = carry ? prev.at : s.checked
      c.lateStart = c.since > c.expectedFrom + window
    } else if (c.resumePending) {
      // Preserve the earlier segment without billing the balance change while unmonitored.
      c.resumeAdjustment = (c.resumeAdjustment ?? 0) + s.balance - c.balance
      c.balance = s.balance
      delete c.resumePending
    }
    c.increases += Math.max(0, s.balance - c.balance)
    c.balance = s.balance
    c.at = s.checked
    if (c.pendingTopUpAt != null && (s.balanceRequestedAt ?? c.at) >= c.pendingTopUpAt) {
      delete c.pendingTopUpAt
      delete c.costBeforeTopUp
    }
    updateCost(c)
  }
  for (const [key, c] of Object.entries(row.costs)) if (!groups.has(key)) c.inactive = true
}

export function balanceDayView(day, row, today, at) {
  const missing = [], entries = []
  const window = (row.minutes ?? 15) * 60000
  const last = day === today ? at : midnight(day, 1)
  for (const [key, c] of Object.entries(row.costs)) {
    if (c.value == null || c.pendingTopUpAt != null || c.lateStart || (!c.inactive && (c.unread || c.resumePending || last - c.at > window + 60000))) missing.push(c.name)
    entries.push({ key, ...c })
  }
  const hasRevenue = !row.unobserved && Number.isFinite(row.revenue) && (day === today || row.closed)
  const totals = calculateProfitAndSpend(row.revenue, entries, hasRevenue && !missing.length)
  // If monitoring stopped for the entire remainder of a past day, we cannot
  // pair that day's full revenue with just the costs before shutdown.
  const provisional = hasRevenue && missing.length > 0 && totals.wallets.some(w =>
    w.value != null && (day === today || last - w.at <= window + 60000))
  return { day, revenue: row.revenue, ...totals, profit: provisional ? row.revenue - totals.cost : totals.profit, missing,
    balanceSince: row.balanceSince, unobserved: !!row.unobserved,
    estimated: true, partialLocal: false, reportedFallback: false, archivedEstimate: false, provisional, subCoverageGaps: [] }
}

export function setWalletTopUp(monitor, input) {
  const { day, key, previous, previousPaid, paid, mode = 'total' } = input
  monitor.change(state => {
    const row = state.profit?.days[day]
    const c = row?.balanceSince != null && Object.hasOwn(row.costs, key) && row.costs[key]
    if (!c || c.opening == null) throw Error('该日期尚无此钱包的余额基准。')
    const { cashPaid: oldPaid } = settleWallet(c)
    if (previous !== c.topUp || (previousPaid !== undefined && previousPaid !== oldPaid) ||
      (input.previousRule && (input.previousRule.kind !== c.rule?.kind || input.previousRule.value !== c.rule?.value)))
      throw Error('充值记录已更新，请重新打开核对。')
    if (mode === 'add' || mode === 'settings') {
      if (day !== dayKey(new Date(Date.now())) || c.inactive) throw Error('请重新打开今天的钱包。')
      const multiplier = creditMultiplier(input.rule)
      if (!(Number.isFinite(c.faceRate) && c.faceRate > 0)) throw Error('等待有效的钱包汇率。')
      if (!state.sites.some(s => ledgerWalletKey(s) === key)) throw Error('找不到这个钱包。')
      const rules = state.profit.walletRules ??= {}
      rules[key] = input.rule
      c.rule = input.rule
      c.multiplier = multiplier
      if (mode === 'settings') {
        if (!input.applyToOpening) return
        c.estimatedPaid ??= c.topUp > 0 && c.paid == null
        c.paid = oldPaid
        c.openingRate = c.faceRate / multiplier
        c.carry = false
      } else {
        const settlement = settleWallet(c, { paid, rule: input.rule })
        if (c.pendingTopUpAt == null) c.costBeforeTopUp = settleWallet(c).cost
        c.estimatedPaid = settlement.estimatedCash
        c.paid = settlement.cashPaid
        c.topUp = settlement.topUp
        c.pendingTopUpAt = Date.now()
      }
    } else if (mode === 'total') {
      if (!Number.isFinite(input.amount) || input.amount < 0) throw Error('请输入非负的累计到账金额。')
      c.paid = paid ?? (c.topUp > 0 ? oldPaid * input.amount / c.topUp : input.amount * (c.openingRate ?? c.rate))
      c.topUp = input.amount
      c.estimatedPaid = paid == null && c.topUp > 0
      if (!c.topUp) {
        delete c.pendingTopUpAt
        delete c.costBeforeTopUp
      }
    } else throw Error('无效的充值操作。')
    if (!Number.isFinite(c.paid) || c.paid < 0 || (c.topUp === 0) !== (c.paid === 0))
      throw Error('请核对累计实付与到账金额。')
    c.openingRate ??= c.rate
    updateCost(c)
    if (!Number.isFinite(c.value) || !(c.rate > 0)) throw Error('充值金额超出可计算范围。')
    let prior = c
    for (const later of Object.keys(state.profit.days).filter(d => d > day).sort()) {
      const next = state.profit.days[later].costs[key]
      if (!next || next.opening == null || !(next.carry ?? (next.since === prior.at))) break
      const settled = settleWallet(next)
      next.estimatedPaid ??= settled.estimatedCash
      next.paid ??= settled.cashPaid
      next.openingRate = prior.rate
      updateCost(next)
      prior = next
    }
  })
}
