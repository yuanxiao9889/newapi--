import { dayKey, isDayKey, profitScale, readDayQuota, siteAddress } from './new-api.mjs'
import { profitSecret, siteIdentity } from './config-transfer.mjs'
import { previousDay } from './daily-spend.mjs'
import { retiredOn } from './site-activity.mjs'
import { balanceAccountingStart, balanceDayView, captureBalances } from './balance-ledger.mjs'

function nextDay(day) {
  const [year, month, date] = day.split('-').map(Number)
  return dayKey(new Date(year, month - 1, date + 1))
}

function costSites(sites, origin) {
  return sites.filter(s => s.origin !== origin && s.accountingOrigin !== origin && !(s.provider === 'custom' && s.origin.startsWith(origin + '/')))
}

export function usesLegacyUsage(day, row) {
  return day < balanceAccountingStart && row.balanceSince == null
}

function unobservedBalances(day) {
  return { balanceSince: new Date(day + 'T00:00:00').getTime(), unobserved: true, costs: {} }
}

function coversMidnight(day, since, minutes) {
  const [y, m, d] = day.split('-').map(Number)
  const gap = new Date(y, m - 1, d).getTime() - since
  return Number.isFinite(since) && gap >= 0 && gap <= (minutes ?? 15) * 60000
}

function coversPeriod(day, today, since, at, minutes) {
  return coversMidnight(day, since, minutes) && (day === today || coversMidnight(nextDay(day), at, minutes))
}

function captureCosts(row, sites, day, today, addMembers) {
  for (const s of sites) {
    const key = siteIdentity(s)
    if (retiredOn(s, day)) {
      delete row.costs[key]
      continue
    }
    let cost = row.costs[key]
    if (!cost && !addMembers) continue
    // A fresh same-day snapshot can supersede or withdraw a previous estimate.
    // Retain archived costs for sites that are no longer monitored.
    if (!cost || (day === today && s.periodDay === day)) {
      cost = row.costs[key] = { name: s.name, value: null }
    }
    if (day === today || cost.rate == null) {
      const rmbRate = s.autoUsd ? s.usdPerUnit * (s.usdRate ?? s.fallbackRate) : s.billing?.rmbRate ?? 1
      cost.rate = rmbRate / (1 + (s.custom?.topUpBonusPercent ?? 0) / 100)
      cost.quotaRate = Number.isFinite(s.quotaScale) ? s.quotaScale * cost.rate : null
      cost.group = s.provider === 'sub2api' ? JSON.stringify([s.origin, s.walletGroup || '']) : null
    }
    const historical = day < today && day !== s.periodDay
    const point = s.history?.find(p => p.day === day)
    const actual = historical ? s.keyUsage?.daily?.find(p => p.label === day)?.actual : null
    if (Number.isFinite(point?.localValue)) {
      cost.localValue = point.localValue * cost.rate
      cost.localSince = point.since
      cost.localAt = point.at ?? (s.periodDay === day ? s.checked : cost.localAt)
    }
    // Older snapshots stored the direct daily total in todayValue/history.
    // A local estimate must never be promoted to a midnight-to-now report.
    const legacyReported = s.provider !== 'custom' && !Object.hasOwn(point ?? {}, 'reportedValue') &&
      s.periodDay === day && s.estimatedSince == null ? point?.value ?? s.todayValue : null
    const reported = actual ?? point?.reportedValue ?? legacyReported
    if (cost.final) cost.reportedValue = cost.value
    else if (!historical || Number.isFinite(reported)) cost.reportedValue = reported == null ? null : reported * cost.rate
    const value = reported ?? point?.value ?? (s.periodDay === day ? s.todayValue : null)
    if (!cost.final && Number.isFinite(value)) {
      cost.value = value * cost.rate
      cost.estimated = day < today || s.estimatedSince != null || s.paused || s.health !== 'ok'
      if (Number.isFinite(actual)) {
        cost.estimated = false
        cost.final = true
      }
    }
    const shared = s.walletSpend?.accountHistory?.find(p => p.day === day && p.group === cost.group)
    const own = cost.group === JSON.stringify([s.origin, s.walletGroup || '']) ? s.walletSpend?.history?.find(p => p.day === day) : null
    const wallet = coversPeriod(day, today, own?.since, own?.at, row.minutes) && !coversPeriod(day, today, shared?.since, shared?.at, row.minutes)
      ? own : shared ?? own
    if (wallet) {
      cost.wallet = wallet.value * cost.rate
      cost.walletAt = wallet.at
      cost.walletSince = wallet.since
      cost.walletAutoUsd = !!s.autoUsd
    }
    // Old custom-balance records retained daily deductions, without each
    // day's first timestamp. Only use consecutive archived days as estimates.
    if (historical && s.provider === 'custom' && Number.isFinite(point?.value) &&
        !Object.hasOwn(point, 'localValue') && s.history.some(p => p.day === previousDay(day))) {
      cost.archivedDaily = point.value * cost.rate
    }
  }
}

// Freeze daily membership and rates so edits and removals cannot rewrite prior profits.
export function captureProfit(state, at) {
  const p = state.profit
  if (!p) return
  const today = dayKey(new Date(at))
  const sites = costSites(state.sites, p.origin)
  for (const [day, row] of Object.entries(p.days)) {
    if (day >= today || !usesLegacyUsage(day, row) || !row.closed || row.coverageReviewed) continue
    row.minutes ??= state.minutes
    captureCosts(row, sites, day, today, false)
    row.coverageReviewed = true
  }
  for (let day = p.lastDay ? nextDay(p.lastDay) : p.start; day <= today; day = nextDay(day)) {
    p.days[day] = { revenue: null, closed: false, costs: {}, minutes: state.minutes }
    if (day < balanceAccountingStart) captureCosts(p.days[day], sites, day, today, true)
    else if (day < today) Object.assign(p.days[day], unobservedBalances(day))
    p.lastDay = day
  }
  if (p.days[today]) {
    p.days[today].minutes ??= state.minutes
    if (today >= balanceAccountingStart) {
      if (p.days[today].balanceSince == null) p.tried = 0
      captureBalances(p.days[today], sites, today, at, p.days[previousDay(today)], p.walletRules)
    } else captureCosts(p.days[today], sites, today, today, true)
  }
}

function dayView(day, row, today) {
  let cost = 0, estimated = false, partialLocal = false, reportedFallback = false, archivedEstimate = false
  const missing = [], groups = new Map(), subCoverageGaps = []
  function addLocal(value, since, at) {
    cost += value
    estimated = true
    partialLocal ||= !coversPeriod(day, today, since, at, row.minutes)
  }
  function add(c) {
    const local = Number.isFinite(c.localValue)
    const reported = Object.hasOwn(c, 'reportedValue') ? c.reportedValue : c.final || !c.estimated ? c.value : null
    if (local && coversPeriod(day, today, c.localSince, c.localAt, row.minutes)) addLocal(c.localValue, c.localSince, c.localAt)
    else if (Number.isFinite(reported) && (!local || reported + 0.000001 >= c.localValue)) {
      cost += reported
      reportedFallback = true
      estimated ||= c.estimated || (day < today && !c.final)
    } else if (!local && Number.isFinite(c.archivedDaily)) {
      cost += c.archivedDaily
      estimated = true
      archivedEstimate = true
    } else if (local) addLocal(c.localValue, c.localSince, c.localAt)
    else if (Number.isFinite(c.value)) addLocal(c.value, null)
    else missing.push(c.name)
  }
  for (const c of Object.values(row.costs)) {
    if (!c.group) add(c)
    else {
      if (!groups.has(c.group)) groups.set(c.group, [])
      groups.get(c.group).push(c)
    }
  }
  for (const members of groups.values()) {
    // Keys expose the same account balance. A later-added Key can have a
    // shorter observation window, so compare deductions in the original unit.
    const wallets = members.filter(c => Number.isFinite(c.wallet))
    if (!wallets.length) {
      members.forEach(add)
      partialLocal = true // Key reports cannot establish the whole account's cost.
      continue
    }
    const raw = c => c.wallet / (c.rate ?? 1)
    const covered = wallets.filter(c => coversPeriod(day, today, c.walletSince, c.walletAt, row.minutes))
    const wallet = (covered.length ? covered : wallets).sort((a, b) => raw(b) - raw(a) || b.walletAt - a.walletAt)[0]
    if (row.estimateFromKnownCosts === true && !covered.length && Number.isFinite(wallet.walletSince) &&
        dayKey(new Date(wallet.walletSince)) === day && !coversMidnight(day, wallet.walletSince, row.minutes)) {
      subCoverageGaps.push({ name: wallet.name, since: wallet.walletSince })
    }
    const quote = wallets.filter(c => c.walletAutoUsd).sort((a, b) => b.walletAt - a.walletAt)[0]
    addLocal(quote ? raw(wallet) * quote.rate : wallet.wallet, wallet.walletSince, wallet.walletAt)
  }
  const ready = row.revenue != null && !partialLocal && !missing.length && (day === today || row.closed)
  const provisional = !ready && row.estimateFromKnownCosts === true && day < today && row.closed &&
    Number.isFinite(row.revenue) && Object.values(row.costs).some(c =>
      [c.wallet, c.localValue, c.value, c.reportedValue, c.archivedDaily].some(Number.isFinite))
  return { day, revenue: row.revenue, cost, missing, estimated, partialLocal, reportedFallback, archivedEstimate,
    provisional, subCoverageGaps: subCoverageGaps.sort((a, b) => a.since - b.since),
    profit: ready || provisional ? row.revenue - cost : null }
}

export function profitView(p, at = Date.now()) {
  if (!p) return null
  const today = dayKey(new Date(at))
  const days = Object.keys(p.days).sort().reverse().map(day => {
    const row = p.days[day]
    if (usesLegacyUsage(day, row)) return dayView(day, row, today)
    // Older backups can contain usage totals without a wallet baseline after the switch.
    const balances = row.balanceSince == null ? { ...row, ...unobservedBalances(day) } : row
    return balanceDayView(day, balances, today, at)
  })
  return { origin: p.origin, userId: p.userId, rate: p.rate, start: p.start, checked: p.checked,
    error: p.error, days }
}

export async function saveProfitSource(monitor, input) {
  const origin = siteAddress(input.origin)
  const previous = monitor.state.profit
  if (previous && previous.origin !== origin) throw Error('当前利润账本已关联其他收入站。')
  const token = String(input.token || '').trim().replace(/^Bearer\s+/i, '') ||
    (previous && await monitor.secret(profitSecret))
  if (!token || token.length > 8192 || /[\r\n]/.test(token)) throw Error('请输入有效的管理员访问令牌。')
  const userId = String(input.userId ?? '').trim()
  if (userId && !/^[1-9]\d*$/.test(userId)) throw Error('用户 ID 应为正整数。')
  const rate = input.rate ?? null
  if (rate != null && !(Number.isFinite(rate) && rate > 0)) throw Error('折算比例必须大于零。')
  const at = Date.now(), day = dayKey(new Date(at))
  const start = input.start ?? previous?.start ?? day
  if (!isDayKey(start) || start > (previous?.start ?? day)) throw Error('请选择有效的起算日期，已有账本只支持向前补查。')
  const preview = { minutes: monitor.state.minutes, costs: {} }
  if (day >= balanceAccountingStart && previous?.days[day]?.balanceSince == null)
    captureBalances(preview, costSites(monitor.state.sites, origin), day, at, previous?.days[previousDay(day)])
  const since = previous?.days[day]?.balanceSince ?? preview.balanceSince
  // Authenticate even for a new baseline whose measurement interval is still empty.
  const [scale, quota] = await Promise.all([profitScale(origin, rate), readDayQuota({ origin, userId }, token, day, at, true)])
  const intervalQuota = since > new Date(day + 'T00:00:00').getTime()
    ? await readDayQuota({ origin, userId }, token, day, at, true, since) : quota
  const cipher = await monitor.crypto.encryptStringAsync(token)
  monitor.change(state => {
    if (state.profit?.revision !== previous?.revision) throw Error('收入站配置已更新，请重新打开设置。')
    const p = state.profit ??= { days: {}, start }
    const costs = costSites(state.sites, origin)
    for (let d = start; d < p.start; d = nextDay(d)) {
      p.days[d] = { revenue: null, closed: false, costs: {}, minutes: state.minutes }
      if (d < balanceAccountingStart) captureCosts(p.days[d], costs, d, day, true)
      else Object.assign(p.days[d], unobservedBalances(d))
    }
    p.start = start
    Object.assign(p, { origin, userId, rate, revision: (p.revision ?? 0) + 1, checked: at, tried: at, error: '', retryAt: 0 })
    captureProfit(state, at)
    if (Object.entries(p.days).some(([d, row]) => d < day && !row.closed)) p.tried = 0
    if (p.days[day].balanceSince === since) Object.assign(p.days[day], { revenue: intervalQuota * scale, scale })
    else p.tried = 0
    monitor.putSecret(profitSecret, cipher)
  })
}

async function closeCosts(monitor, source, day, today) {
  const row = structuredClone(source.days[day])
  const sites = costSites(monitor.state.sites, source.origin)
  captureCosts(row, sites, day, today, false)
  for (const s of sites) {
    const identity = siteIdentity(s)
    const c = row.costs[identity]
    if (!c || c.final || coversPeriod(day, today, c.localSince, c.localAt, row.minutes) || !c.quotaRate || s.paused || (s.provider ?? 'new-api') !== 'new-api') continue
    // An earlier request may have been awaiting a response when this site switched accounts.
    const current = monitor.state.sites.find(site => site.id === s.id)
    if (!current || current.paused || siteIdentity(current) !== identity) continue
    try {
      const token = await monitor.secret(s.id)
      const reported = await readDayQuota(current, token, day, Date.now(), false) * c.quotaRate
      c.value = reported
      c.reportedValue = reported
      c.estimated = false
      c.final = true
    } catch {
      // Balance-only credentials can still supply the archived estimate.
    }
  }
  return row.costs
}

function currentRevenue(monitor, force) {
  if (monitor.revenueFlight) return monitor.revenueFlight
  const at = Date.now(), today = dayKey(new Date(at))
  const initial = monitor.state.profit
  if (!initial || at < initial.retryAt || (!force && initial.lastDay === today && at - initial.tried < monitor.state.minutes * 60000)) return
  const current = () => monitor.state.profit?.revision === initial.revision
  monitor.change(state => { captureProfit(state, at); state.profit.tried = at })
  monitor.revenueFlight = (async () => {
    const source = monitor.state.profit
    const token = await monitor.secret(profitSecret)
    const scale = await profitScale(source.origin, source.rate)
    const revenue = await readDayQuota(source, token, today, at, true, source.days[today].balanceSince) * scale
    if (!current()) return
    monitor.change(state => {
      Object.assign(state.profit.days[today], { revenue, scale })
      Object.assign(state.profit, { checked: at, error: '', retryAt: 0 })
    })
    return { at, today, source, token, scale, current }
  })().catch(e => {
    if (current()) monitor.change(state => Object.assign(state.profit, { error: e.message, retryAt: e.retryAt || 0 }))
    throw e
  }).finally(() => { monitor.revenueFlight = null })
  return monitor.revenueFlight
}

export async function refreshProfitRevenue(monitor) {
  const result = await currentRevenue(monitor, true)
  if (!result) throw Error(monitor.state.profit?.error || '收入站设置已更新，请重新刷新。')
}

export async function pollProfit(monitor, force) {
  const result = await currentRevenue(monitor, force)?.catch(() => null)
  if (!result) return
  const { at, today, source, token, scale, current } = result
  try {
    // Settle missed local days in bounded batches after sleep or an extended shutdown.
    const outstanding = Object.keys(source.days).filter(day => day < today && !source.days[day].closed)
    for (const day of outstanding.slice(0, 7)) {
      const row = source.days[day]
      const value = await readDayQuota(source, token, day, at, true, row.balanceSince) * (row.scale ?? scale)
      const costs = usesLegacyUsage(day, row) ? await closeCosts(monitor, source, day, today) : null
      if (!current()) return
      monitor.change(state => Object.assign(state.profit.days[day], { revenue: value, ...(costs && { costs }), closed: true }))
    }
    if (outstanding.length > 7) monitor.change(state => { state.profit.tried = 0 })
    // Revisit a closed day when an upstream can replace a missing or estimated reading.
    const sites = costSites(monitor.state.sites, source.origin).filter(s => !s.paused)
    const retry = Object.entries(source.days).filter(([day, row]) => usesLegacyUsage(day, row) && row.closed && sites.some(s => {
      const c = row.costs[siteIdentity(s)]
      return c && !c.final && !coversPeriod(day, today, c.localSince, c.localAt, row.minutes) && ((c.quotaRate && s.usage && (s.provider ?? 'new-api') === 'new-api') ||
        s.keyUsage?.daily?.some(p => p.label === day && Number.isFinite(p.actual)))
    })).sort(([, a], [, b]) => (a.costCheck ?? 0) - (b.costCheck ?? 0))[0]
    if (retry) {
      const [day] = retry
      const costs = await closeCosts(monitor, source, day, today)
      if (current()) monitor.change(state => Object.assign(state.profit.days[day], { costs, costCheck: at }))
    }
  } catch (e) {
    if (current()) monitor.change(state => Object.assign(state.profit, { error: e.message, retryAt: e.retryAt || 0 }))
  }
}
