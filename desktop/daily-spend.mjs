import { dayKey } from './new-api.mjs'
import { retiredOn } from './site-activity.mjs'

// SUB2API reports spending per Key. Its wallet and subscription can cover other Keys.
function spendingDelta(provider, previous, data) {
  if (provider === 'sub2api') {
    if (previous.balanceKind === 'quota' && data.balanceKind === 'quota') {
      if (Number.isFinite(previous.quotaUsed) && Number.isFinite(data.quotaUsed) && data.quotaUsed >= previous.quotaUsed)
        return data.quotaUsed - previous.quotaUsed
      if (Number.isFinite(previous.balance) && Number.isFinite(data.balance))
        return Math.max(0, previous.balance - data.balance)
    }
    const before = previous.keyUsage?.total?.actual, after = data.keyUsage?.total?.actual
    if (Number.isFinite(before) && Number.isFinite(after) && after >= before) return after - before
    return null
  }
  if (Number.isFinite(previous.usedQuota) && Number.isFinite(data.usedQuota) && data.usedQuota >= previous.usedQuota)
    return (data.usedQuota - previous.usedQuota) * data.quotaScale
  if (Number.isFinite(previous.balance) && Number.isFinite(data.balance))
    return Math.max(0, previous.balance - data.balance)
  return null
}

export function usesLocal(reported, local, zeroBalance) {
  return local != null && (reported == null || (local > 0 && (reported === 0 || zeroBalance)))
}

// The wallet can include several Keys. Only use a group estimate once, when no
// positive Key reading is attributable, or compare it directly for a lone Key.
export function pickWalletReading(members) {
  if (members.length === 1) {
    const [m] = members
    return m.wallet != null && (m.localValue == null || m.wallet > m.localValue) ? m : null
  }
  if (members.some(m => m.localValue > 0 || m.value > 0)) return null
  return members.filter(m => Number.isFinite(m.wallet)).sort((a, b) => b.walletAt - a.walletAt)[0] ?? null
}

export function reconcilePoint(day, reportedValue, localValue, since, zeroBalance) {
  const value = usesLocal(reportedValue, localValue, zeroBalance) ? localValue : reportedValue
  return { day, value, reportedValue, localValue, since, zeroBalance }
}

export function previousDay(day) {
  const [year, month, date] = day.split('-').map(Number)
  return dayKey(new Date(year, month - 1, date - 1))
}

export function dailySpend(provider, previous, data, now) {
  const day = data.periodDay || dayKey(new Date(now))
  const yesterday = previousDay(day)
  const compatible = previous?.checked > 0 && previous.unit === data.unit &&
    previous.balanceScope === data.balanceScope &&
    (previous.quotaScale == null || previous.quotaScale === data.quotaScale)
  const lastDay = compatible && (previous.periodDay || dayKey(new Date(previous.checked)))
  const history = new Map()
  if (compatible) for (const p of previous.history ?? []) history.set(p.day, p)
  for (const p of data.history ?? []) {
    const prior = history.get(p.day)
    // New API also returns cached points when the server has no newer detail.
    if (p.day === day || Object.hasOwn(p, 'reportedValue')) continue
    history.set(p.day, { ...reconcilePoint(p.day, p.value, prior?.localValue ?? null, prior?.since ?? null, prior?.zeroBalance ?? false), at: prior?.at })
  }
  const prior = lastDay === day ? history.get(day) : null
  // Older balance-only snapshots already contain an estimate we can continue.
  const legacy = lastDay === day && prior?.localValue === undefined && previous.estimatedSince != null
  let localValue = prior?.localValue ?? (legacy ? previous.todayValue : null)
  let since = prior?.since ?? (legacy ? previous.estimatedSince : null)
  if ((lastDay === day || lastDay === yesterday) && !retiredOn(previous, lastDay)) {
    const delta = spendingDelta(provider, previous, data)
    if (delta !== null) {
      localValue = (localValue ?? 0) + delta
      since ??= previous.checked
    }
  }
  const point = reconcilePoint(day, data.todayValue ?? null, localValue, since, data.balance === 0)
  point.at = now
  if (point.value === null) history.delete(day)
  else history.set(day, point)
  return { periodDay: day, todayValue: point.value,
    estimatedSince: usesLocal(point.reportedValue, localValue, point.zeroBalance) ? since : null,
    history: [...history.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-62) }
}
