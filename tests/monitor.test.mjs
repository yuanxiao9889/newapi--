import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Monitor, displayState } from '../desktop/monitor.mjs'
import { querySite, requestJson, siteAddress } from '../desktop/new-api.mjs'
import { deliver, emptyMail, mailConfig } from '../desktop/mail.mjs'
import { querySub2Api } from '../desktop/sub2api.mjs'
import { captureProfit, pollProfit, profitView, refreshProfitRevenue, saveProfitSource } from '../desktop/profit.mjs'
import { setWalletTopUp } from '../desktop/balance-ledger.mjs'
import { calculateProfitAndSpend } from '../desktop/recharge-rule.mjs'
import { exportConfig, importConfig, siteIdentity } from '../desktop/config-transfer.mjs'

test('settlement reconciles cash, credited units, net consumption and total profit', () => {
  const base = { opening: 0, openingRate: 1, faceRate: 1 }
  const standard = { kind: 'standard' }, factor = { kind: 'multiplier', value: 1.15 }, rebate = { kind: 'rebate', value: 15 }
  for (const [rule, credited, cost] of [[standard, 100, 23], [factor, 115, 20], [rebate, 115, 20]]) {
    const wallet = { ...base, balance: credited - 23, recharge: { paid: 100, rule } }
    const result = calculateProfitAndSpend(30, [wallet])
    assert.equal(result.cashPaid, 100)
    assert.equal(result.wallets[0].topUp, credited)
    assert.equal(result.cost, cost)
    assert.equal(result.profit, 30 - cost)
    const unused = calculateProfitAndSpend(0, [{ ...wallet, balance: credited }])
    assert.equal(unused.profit, 0)
    assert.equal(unused.cashPaid, 100)
  }
  const usd = { ...base, faceRate: 7, balance: 23, recharge: { paid: 140, rule: rebate } }
  const refund = { opening: 115, openingRate: 100 / 115, balance: 126.5 }
  const mixed = { opening: 100, openingRate: 1, faceRate: 1, balance: 172, recharge: { paid: 100, rule: rebate } }
  const result = calculateProfitAndSpend(50, [usd, refund, mixed])
  assert.equal(result.wallets[0].topUp, 23)
  assert.equal(result.wallets[1].value, -10)
  assert.equal(result.wallets[2].value, 40)
  assert.equal(result.cashPaid, 240)
  assert.equal(result.profit, 20)
  const pending = calculateProfitAndSpend(50, [{ ...usd, balance: 0, pendingTopUpAt: 1 }])
  assert.equal(pending.cashPaid, 140)
  assert.equal(pending.wallets[0].value, null)
  assert.equal(pending.profit, null)
})

test('daily wallet baselines net refunds and credited top-ups, ignore platform usage and settle the same income interval', async t => {
  const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime()
  let now = at(1, 10), revenue = 100
  t.mock.method(Date, 'now', () => now)
  const crypto = { encryptStringAsync: async s => Buffer.from(s), decryptStringAsync: async b => ({ result: b.toString() }) }
  const mon = new Monitor(':memory:', crypto), restored = new Monitor(':memory:', crypto)
  t.after(() => { mon.db.close(); restored.db.close() })
  const requests = []
  t.mock.method(globalThis, 'fetch', async url => {
    const u = new URL(url)
    assert.equal(u.hostname, 'income.test')
    if (u.pathname === '/api/status') return Response.json({ success: true, data: { quota_display_type: 'CNY', quota_per_unit: 1, usd_exchange_rate: 1 } })
    assert.equal(u.pathname, '/api/log/stat')
    requests.push(Number(u.searchParams.get('start_timestamp')))
    return Response.json({ success: true, data: { quota: revenue } })
  })
  const site = { id: 'wallet', provider: 'custom', name: '上游', origin: 'https://wallet.test/balance',
    custom: { currency: 'CNY', auth: 'bearer', balancePath: 'balance', topUpBonusPercent: 15 },
    keyFingerprint: createHash('sha256').update('key').digest('hex'), accountId: null,
    unit: 'CNY', balance: 115, checked: now, tried: now, threshold: 0, paused: false, revision: 1,
    history: [], logs: [], health: 'ok', periodDay: '2026-12-01', todayValue: 9999 }
  mon.change(s => { s.sites.push(site) })
  mon.putSecret('wallet', Buffer.from('key'))
  await saveProfitSource(mon, { origin: 'https://income.test', userId: '1', token: 'admin', rate: 1 })
  const view = () => profitView(mon.state.profit, now).days[0]
  const setBalance = (value, time) => {
    now = time
    mon.change(s => Object.assign(s.sites[0], { balance: value, checked: now, tried: now }))
  }
  setBalance(46, at(1, 10, 5))
  assert.equal(Math.round(view().cost), 60)
  setBalance(57.5, at(1, 10, 10))
  assert.equal(Math.round(view().cost), 50)
  setBalance(172.5, at(1, 10, 12))
  const key = view().wallets[0].key, day = view().day
  assert.equal(displayState(mon.state).sites[0].ledgerWalletKey, key)
  assert.equal(Math.round(view().cost), -50)
  setWalletTopUp(mon, { day, key, amount: 115, previous: 0 })
  assert.throws(() => setWalletTopUp(mon, { day, key, amount: 230, previous: 0 }), /重新打开/)
  assert.equal(Math.round(view().cost), 50)
  assert.equal(view().wallets[0].increases, 126.5)
  await pollProfit(mon, true)
  assert.equal(requests.at(-1), at(1, 10) / 1000)
  assert.equal(Math.round(view().profit), 50)
  setBalance(172.5, at(1, 23, 55))
  setBalance(161, at(2, 0, 5))
  revenue = 30
  await pollProfit(mon, true)
  assert.equal(requests.at(-1), at(1, 10) / 1000)
  assert.ok(requests.includes(at(2, 0) / 1000))
  assert.equal(view().wallets[0].opening, 172.5)
  assert.equal(Math.round(view().cost), 10)
  setWalletTopUp(mon, { day: view().day, key, mode: 'add', previous: 0, paid: 50, rule: { kind: 'rebate', value: 20 } })
  assert.deepEqual([Math.round(view().cost), Math.round(view().profit), view().provisional], [10, 20, true])
  setBalance(221, at(2, 0, 6))
  assert.equal(view().provisional, false)
  const { bytes } = await exportConfig(mon, 'fixture-password')
  await importConfig(restored, bytes, 'fixture-password', true, 'restore')
  assert.equal(restored.state.profit.days[view().day].costs[key].paid, 50)
  assert.deepEqual(restored.state.profit.walletRules[key], { kind: 'rebate', value: 20 })
  assert.deepEqual(displayState(restored.state).profit, displayState(mon.state).profit)
})

test('income refresh shares the current read and completes while a wallet query is still pending', async t => {
  const at = new Date(2026, 11, 8, 16).getTime(), day = '2026-12-08'
  t.mock.method(Date, 'now', () => at)
  const mon = new Monitor(':memory:', { decryptStringAsync: async b => ({ result: b.toString() }) })
  t.after(() => mon.db.close())
  mon.change(s => {
    s.sites.push({ id: 'slow', name: '慢站', provider: 'custom', origin: 'https://slow.test/balance',
      custom: { auth: 'bearer', balancePath: 'balance', currency: 'CNY' }, health: 'ok',
      unit: 'CNY', balance: 100, checked: at, tried: at, accountId: null, logs: [], history: [] })
    s.profit = { origin: 'https://income.test', start: day, days: {}, rate: 1, revision: 1 }
    mon.putSecret('slow', Buffer.from('wallet'))
    mon.putSecret('profit-source', Buffer.from('income'))
  })
  let releaseWallet, statReads = 0
  const waiting = new Promise(done => { releaseWallet = done })
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input)
    if (url.host === 'slow.test') { await waiting; return Response.json({ balance: 100 }) }
    if (url.pathname === '/api/status')
      return Response.json({ success: true, data: { quota_display_type: 'USD', quota_per_unit: 1 } })
    statReads++
    return Response.json({ success: true, data: { quota: 123 } })
  })
  const sweep = mon.sweep(true)
  try {
    await refreshProfitRevenue(mon)
    assert.equal(mon.flights.has('slow'), true)
    assert.equal(mon.state.profit.days[day].revenue, 123)
    assert.equal(statReads, 1)
  } finally { releaseWallet(); await sweep }
})

test('restored platform readings only settle profit before wallet accounting began', async t => {
  const now = new Date(2026, 11, 3, 10).getTime()
  t.mock.method(Date, 'now', () => now)
  const crypto = { encryptStringAsync: async s => Buffer.from(s), decryptStringAsync: async b => ({ result: b.toString() }) }
  const old = new Monitor(':memory:', crypto), restored = new Monitor(':memory:', crypto)
  t.after(() => { old.db.close(); restored.db.close() })
  const upstream = { id: 'wallet', name: '上游', origin: 'https://upstream.test', provider: 'new-api', accountId: 1,
    health: 'ok', unit: 'CNY', balance: 100, checked: now, usage: true, quotaScale: 1,
    threshold: 0, paused: false, history: [], logs: [] }
  const key = siteIdentity(upstream)
  const row = (closed, final = false) => ({ revenue: closed ? 200 : null, closed, costs: {
    [key]: { name: upstream.name, value: 180, reportedValue: 180, rate: 1, quotaRate: 1, final },
  } })
  old.state.sites = [upstream]
  old.state.profit = { origin: 'https://income.test', userId: '1', rate: 1, revision: 1, checked: now,
    start: '2026-11-30', lastDay: '2026-12-03', days: {
      '2026-11-30': row(true, true), '2026-12-01': row(true), '2026-12-02': row(false), '2026-12-03': row(false),
    } }
  old.putSecret('wallet', Buffer.from('fixture-cost'))
  old.putSecret('profit-source', Buffer.from('fixture-admin'))
  const { bytes } = await exportConfig(old, 'fixture-password')
  await importConfig(restored, bytes, 'fixture-password', true, 'restore')

  const days = () => Object.fromEntries(displayState(restored.state).profit.days.map(d => [d.day, d]))
  function assertArchivedDays() {
    const book = days()
    assert.equal(book['2026-11-30'].profit, 20)
    assert.equal(book['2026-11-30'].reportedFallback, true)
    for (const day of ['2026-12-01', '2026-12-02']) {
      assert.equal(book[day].profit, null)
      assert.equal(book[day].unobserved, true)
      assert.equal(book[day].reportedFallback, false)
    }
  }
  assertArchivedDays()
  assert.equal(days()['2026-12-03'].reportedFallback, false)
  const requests = []
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input)
    requests.push(url)
    return Response.json({ success: true, data: url.pathname === '/api/status'
      ? { quota_display_type: 'CNY', quota_per_unit: 1, usd_exchange_rate: 1 } : { quota: 240 } })
  })
  await pollProfit(restored, true)
  assertArchivedDays()
  assert.equal(days()['2026-12-02'].revenue, 240)
  assert.equal(restored.state.profit.days['2026-12-02'].closed, true)
  assert.ok(requests.some(url => url.pathname === '/api/log/stat' &&
    Number(url.searchParams.get('start_timestamp')) === new Date(2026, 11, 2).getTime() / 1000))
  assert.ok(requests.every(url => url.hostname === 'income.test'))
})

test('cash paid and face credit have distinct costs across mixed rebates, refunds and day rollover', t => {
  let now = new Date(2026, 11, 1, 10).getTime()
  t.mock.method(Date, 'now', () => now)
  const mon = new Monitor(':memory:', {})
  t.after(() => mon.db.close())
  const day = '2026-12-01'
  mon.change(s => {
    s.sites.push({ id: 'test', origin: 'https://wallet.test', name: '上游', accountId: 1, unit: 'USD',
      balance: 0, health: 'ok', checked: now, history: [], logs: [] })
    s.profit = { origin: 'https://income.test', days: {}, start: day }
  })
  const view = () => profitView(mon.state.profit, now).days[0]
  const wallet = () => view().wallets[0]
  const key = wallet().key
  function sample(balance) {
    now += 1000
    mon.change(s => Object.assign(s.sites[0], { balance, checked: now }))
  }
  function add(paid, multiplier) {
    now += 1000
    setWalletTopUp(mon, { day, key, mode: 'add', previous: wallet().topUp, paid,
      rule: multiplier === 1.15 ? { kind: 'rebate', value: 15 } : { kind: 'standard' } })
  }
  assert.equal(wallet().faceUnit, 'CNY')
  add(100, 1.15)
  assert.equal(wallet().awaitingBalance, true)
  sample(115)
  assert.equal(wallet().awaitingBalance, false)
  assert.ok(Math.abs(view().cost) < 1e-8)
  sample(103.5)
  assert.ok(Math.abs(view().cost - 10) < 1e-8)
  sample(115)
  add(85, 1)
  sample(160)
  assert.equal(wallet().paid, 185)
  assert.ok(Math.abs(view().cost - 37) < 1e-8)
  setWalletTopUp(mon, { day, key, mode: 'settings', previous: wallet().topUp, rule: { kind: 'multiplier', value: 1.2 } })
  assert.ok(Math.abs(view().cost - 37) < 1e-8)
  now = new Date(2026, 11, 1, 23, 57).getTime()
  sample(160)
  now = new Date(2026, 11, 2, 0, 2).getTime()
  sample(120)
  assert.ok(Math.abs(view().cost - 37) < 1e-8)
  assert.equal(wallet().multiplier, 1.2)
  const old = mon.state.profit.days[day].costs[key]
  setWalletTopUp(mon, { day, key, previous: old.topUp, previousPaid: 185, amount: 200, paid: 180 })
  assert.ok(Math.abs(view().cost - 36) < 1e-8)
  assert.throws(() => setWalletTopUp(mon, { day, key, previous: 200, previousPaid: 185, amount: 200, paid: 190 }))
})

test('failed wallets retain observed costs, skip missing readings and reconcile after recovery', () => {
  const at = new Date(2026, 11, 8, 10).getTime(), day = '2026-12-08'
  const site = { id: 'ok', name: '正常', origin: 'https://ok.test', unit: 'CNY', accountId: 1,
    health: 'ok', balance: 50, checked: at }
  const failed = { ...site, id: '403', name: '权限不足', origin: 'https://failed.test' }
  const offline = { ...site, id: 'offline', name: '超时', origin: 'https://offline.test', health: 'offline', balance: null }
  const state = { minutes: 15, sites: [site, failed, offline], profit: { origin: 'https://income.test', start: day, days: {} } }
  captureProfit(state, at)
  const row = state.profit.days[day]
  const snapshot = time => {
    captureProfit(state, time)
    return profitView(state.profit, time).days[0]
  }
  const next = at + 60_000
  Object.assign(site, { balance: 40, checked: next })
  Object.assign(failed, { balance: 45, checked: next })
  assert.equal(snapshot(next).profit, null)
  row.revenue = 12
  failed.health = 'invalid'
  let view = snapshot(next + 1)
  assert.deepEqual([view.cost, view.profit, view.provisional, view.missing], [15, -3, true, ['权限不足', '超时']])
  Object.assign(failed, { health: 'ok', balance: 47, checked: next + 2 })
  Object.assign(offline, { health: 'ok', balance: 0, checked: next + 2 })
  view = snapshot(next + 2)
  assert.deepEqual([view.cost, view.profit, view.provisional, view.missing], [13, -1, false, []])
})

test('wallet totals deduplicate shared accounts and isolate rate, membership and observation gaps', () => {
  const start = new Date(2026, 11, 1, 12).getTime(), minute = 60_000, day = '2026-12-01'
  const w = { id: 'a', name: 'A', provider: 'sub2api', origin: 'https://wallet.test', walletGroup: 'one',
    balanceKind: 'wallet', balance: 100, unit: 'USD', health: 'ok', checked: start, autoUsd: true, usdRate: 7, usdPerUnit: 1 }
  const s = { minutes: 15, sites: [w, { ...w, id: 'b' }, { ...w, id: 'own', origin: 'https://income.test' }],
    profit: { origin: 'https://income.test', start: day, days: {} } }
  function snapshot(t) {
    captureProfit(s, t)
    const key = Object.keys(s.profit.days).sort().at(-1)
    s.profit.days[key].revenue = 100
    return profitView(s.profit, t).days[0]
  }
  assert.equal(snapshot(start).wallets.length, 1)
  const sharedKey = snapshot(start).wallets[0].key
  assert.deepEqual(displayState(s).sites.slice(0, 2).map(site => site.ledgerWalletKey), [sharedKey, sharedKey])
  Object.assign(w, { balance: 90, checked: start + minute, usdRate: 8 })
  assert.equal(snapshot(w.checked).profit, 30)
  s.sites.shift()
  assert.equal(snapshot(start + 2 * minute).cost, 70)
  s.sites.push({ ...w, id: 'second', walletGroup: 'two', balance: 500, checked: start + 3 * minute })
  assert.equal(snapshot(start + 3 * minute).cost, 70)
  const remaining = s.sites[0]
  Object.assign(remaining, { checked: start + 4 * minute, balance: 101 })
  assert.equal(snapshot(remaining.checked).cost, -7)
  s.sites.push({ ...w, id: 'quota', name: '只有 Key 额度', walletGroup: 'three', balanceKind: 'quota' })
  assert.deepEqual(snapshot(remaining.checked).missing, ['只有 Key 额度'])
  assert.equal(snapshot(remaining.checked).profit, 107)
  assert.equal(snapshot(remaining.checked).provisional, true)
  const restart = new Date(2026, 11, 4, 12).getTime()
  const last = snapshot(restart)
  assert.equal(last.balanceSince, restart)
  assert.equal(last.profit, null)
  for (const skipped of profitView(s.profit, restart).days.slice(1, 3)) {
    assert.equal(skipped.unobserved, true)
    assert.equal(skipped.profit, null)
  }
})

test('admin profit persists net site-wide revenue and reconciles each local calendar day once', async (t) => {
  const crypto = { encryptStringAsync: async v => Buffer.from(v), decryptStringAsync: async v => ({ result: v.toString() }) }
  const dir = await mkdtemp(join(tmpdir(), 'quotadesk-profit-'))
  const database = join(dir, 'profit.sqlite')
  let m = new Monitor(database, crypto)
  t.after(async () => { m.db.close(); await rm(dir, { recursive: true, force: true }) })
  const at = (day, hour) => new Date(2026, 0, day, hour).getTime()
  let now = at(31, 14), denied = false, missCost = false, todayQuota = 112
  t.mock.method(Date, 'now', () => now)
  const seen = []
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const u = new URL(input)
    const ok = data => Response.json({ success: true, data })
    if (u.pathname === '/api/status') {
      assert.ok(!options.headers.Authorization)
      return ok({ quota_display_type: 'USD', quota_per_unit: 8, usd_exchange_rate: 7 })
    }
    assert.equal(u.searchParams.get('type'), '2')
    const end = Number(u.searchParams.get('end_timestamp'))
    if (u.host === 'income.test') {
      assert.equal(u.pathname, '/api/log/stat')
      assert.equal(options.headers['New-Api-User'], '23')
      assert.equal(options.headers.Authorization, 'Bearer fixture-admin')
      assert.ok(!u.searchParams.has('username'))
      seen.push([Number(u.searchParams.get('start_timestamp')), end])
      if (denied) return new Response(null, { status: 403 })
      return ok({ quota: end === at(32, 0) / 1000 - 1 ? 128 : todayQuota })
    }
    assert.equal(u.host, 'upstream.test')
    assert.equal(u.pathname, '/api/log/self/stat')
    assert.equal(options.headers.Authorization, 'Bearer fixture-cost')
    return missCost ? new Response(null, { status: 503 }) : ok({ quota: 28 })
  })
  const source = { origin: 'https://income.test', token: 'fixture-admin', userId: '23', rate: null }
  const upstream = { id: 'u', name: '上游', origin: 'https://upstream.test', accountId: 1, provider: 'new-api',
    health: 'ok', unit: 'USD', quotaScale: 0.125, balance: 200, usage: true, checked: now, tried: now, threshold: 0,
    paused: false, revision: 1, history: [], logs: [], periodDay: '2026-01-31', todayValue: 5, billing: { unit: 'USD', rmbRate: 6 } }
  m.change(s => { s.sites = [upstream, { ...upstream, id: 'self', origin: source.origin }] })
  for (const id of ['u', 'self']) m.putSecret(id, Buffer.from('fixture-cost'))
  denied = true
  await assert.rejects(saveProfitSource(m, source), /权限/)
  assert.equal(m.state.profit, undefined)
  denied = false
  await saveProfitSource(m, source)
  const days = () => displayState(m.state).profit.days
  assert.equal(days()[0].revenue, 98)
  assert.equal(days()[0].cost, 30)
  assert.equal(days()[0].profit, 68)
  assert.deepEqual(seen.at(-1), [at(31, 0) / 1000, now / 1000])
  assert.ok(!JSON.stringify(m.state).includes('fixture-admin'))
  m.db.close()
  m = new Monitor(database, crypto)
  now = at(32, 9)
  todayQuota = 0
  m.change(s => { for (const site of s.sites) Object.assign(site, { tried: now, periodDay: '2026-02-01', todayValue: null }) })
  missCost = true
  await m.sweep()
  assert.deepEqual(seen.at(-1), [at(31, 0) / 1000, at(32, 0) / 1000 - 1])
  assert.deepEqual(days().map(r => [r.day, r.revenue, r.cost, r.profit, r.estimated]), [
    ['2026-02-01', 0, 0, null, false], ['2026-01-31', 112, 30, 82, true],
  ])
  assert.deepEqual(days()[0].missing, ['上游'])
  missCost = false
  now += 16 * 60000
  m.change(s => { for (const site of s.sites) Object.assign(site, { tried: now, todayValue: 1 }) })
  await Promise.all([m.sweep(), m.sweep()])
  assert.deepEqual(days().map(r => [r.revenue, r.cost, r.profit]), [[0, 6, -6], [112, 21, 91]])
  denied = true
  await assert.rejects(saveProfitSource(m, source), /权限/)
  assert.equal(days()[0].profit, -6)
  const dest = new Monitor(':memory:', crypto)
  t.after(() => dest.db.close())
  const { bytes } = await exportConfig(m, 'fixture-password')
  assert.ok(!bytes.includes(Buffer.from('fixture-admin')))
  await importConfig(dest, bytes, 'fixture-password', false)
  assert.deepEqual(displayState(dest.state).profit, displayState(m.state).profit)
  assert.equal(await dest.secret('profit-source'), 'fixture-admin')
})

test('retirement releases a missing daily cost and survives restart, missed days and reactivation', async t => {
  const at = d => new Date(2026, 10, d, 12).getTime()
  t.mock.timers.enable({ apis: ['Date'], now: at(25) })
  const dir = await mkdtemp(join(tmpdir(), 'quotadesk-retire-'))
  const file = join(dir, 'profit.sqlite')
  const crypto = { encryptStringAsync: async v => Buffer.from(v), decryptStringAsync: async v => ({ result: v.toString() }) }
  let m = new Monitor(file, crypto)
  t.after(async () => { m.db.close(); await rm(dir, { recursive: true, force: true }) })
  let calls = 0
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input)
    if (url.host === 'income.test') return Response.json({ success: true, data: url.pathname === '/api/status'
      ? { quota_display_type: 'CNY', quota_per_unit: 1, usd_exchange_rate: 1 } : { quota: 80 } })
    calls++
    return Response.json({ balance: 40 })
  })
  const { ticket } = await m.probe({ provider: 'custom', origin: 'https://cost.test/balance', token: 'fixture',
    custom: { auth: 'bearer', balancePath: 'balance', currency: 'CNY' } })
  const id = m.saveSite({ ticket, name: '旧上游', threshold: 50 })
  await saveProfitSource(m, { origin: 'https://income.test', token: 'admin', rate: 1 })
  const rows = () => displayState(m.state).profit.days
  const key = siteIdentity(m.state.sites[0])
  await m.updateSite({ id, paused: true })
  assert.deepEqual([rows()[0].profit, rows()[0].missing], [null, ['旧上游']])
  // A previously settled day must keep its recorded cost and exchange rate.
  m.change(s => {
    s.profit.start = '2026-11-24'
    s.profit.days[s.profit.start] = { revenue: 70, closed: true, coverageReviewed: true,
      costs: { [key]: { name: '旧上游', value: 9, final: true, rate: 1 } } }
  })
  await m.updateSite({ id, retired: true })
  await m.refreshSite(id)
  assert.equal(calls, 1)
  assert.ok(m.state.notices[0].closed)
  assert.deepEqual(rows().map(r => [r.cost, r.profit, r.missing]), [[0, 80, []], [9, 61, []]])
  const restored = new Monitor(':memory:', crypto)
  t.after(() => restored.db.close())
  const { bytes } = await exportConfig(m, 'fixture-password')
  await importConfig(restored, bytes, 'fixture-password', false)
  assert.equal(displayState(restored.state).sites[0].retiredFrom, '2026-11-25')
  assert.deepEqual(displayState(restored.state).profit.days, rows())
  m.db.close()
  t.mock.timers.setTime(at(28))
  m = new Monitor(file, crypto)
  assert.equal(displayState(m.state).sites[0].retiredFrom, '2026-11-25')
  await m.sweep(true)
  assert.equal(calls, 1)
  assert.ok(rows().filter(r => r.day >= '2026-11-25').every(r => r.profit === 80))
  await m.updateSite({ id, retired: false })
  assert.equal(calls, 2)
  assert.deepEqual(rows().map(r => r.profit), [null, 80, 80, 80, 61])
  await m.updateSite({ id, retired: true })
  await m.updateSite({ id, retired: false })
  assert.deepEqual(m.state.sites[0].retirements, [{ from: '2026-11-25', until: '2026-11-28' }])
  assert.ok(rows().slice(1, 4).every(r => !r.missing.length && r.cost === 0))
})

test('profit backfills whole days and counts a shared wallet once even when Keys report spend', async t => {
  const m = new Monitor(':memory:', { encryptStringAsync: async v => Buffer.from(v), decryptStringAsync: async v => ({ result: v.toString() }) })
  t.after(() => m.db.close())
  const now = new Date(2026, 10, 2, 18).getTime(), today = '2026-11-02'
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async url => Response.json({ success: true,
    data: new URL(url).pathname === '/api/status' ? { quota_display_type: 'CNY', quota_per_unit: 1, usd_exchange_rate: 1 } : { quota: 30 } }))
  const wallet = { provider: 'sub2api', name: '共享钱包', origin: 'https://wallet.test',
    unit: 'USD', walletGroup: '', balanceKind: 'wallet', balance: 3, health: 'ok', paused: false,
    periodDay: today, todayValue: null, history: [], tried: now,
    walletSpend: { history: [{ day: today, value: 9, at: now, since: new Date(2026, 10, 1, 23, 59).getTime() }] } }
  m.change(s => { s.sites = ['a', 'b'].map(id => ({ ...wallet, id, keyFingerprint: id })) })
  await saveProfitSource(m, { origin: 'https://income.test', token: 'fixture', start: '2026-10-31' })
  const rows = () => displayState(m.state).profit.days
  assert.equal(rows()[0].profit, 21)
  assert.equal(rows()[0].estimated, true)
  await m.sweep()
  assert.deepEqual(rows().map(r => [r.day, r.revenue, r.profit]), [[today, 30, 21], ['2026-11-01', 30, null], ['2026-10-31', 30, null]])
  m.change(s => { s.sites[1].todayValue = 2 })
  assert.deepEqual([rows()[0].cost, rows()[0].profit, rows()[0].missing], [9, 21, []])
  m.change(s => { s.sites[0].todayValue = 0; s.sites[1].todayValue = 2 })
  assert.equal(rows()[0].cost, 9)
  assert.equal(rows()[0].estimated, true)
  await saveProfitSource(m, { origin: 'https://income.test', token: '', start: '2026-10-30' })
  await m.sweep()
  assert.deepEqual(rows().map(r => r.day), [today, '2026-11-01', '2026-10-31', '2026-10-30'])
})

test('today’s profit rebuilds from current readings on open and drops a withdrawn wallet cost', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotadesk-current-profit-'))
  const file = join(dir, 'profit.sqlite'), day = '2026-11-26'
  const now = new Date(2026, 10, 26, 12).getTime()
  t.mock.method(Date, 'now', () => now)
  let m = new Monitor(file, {})
  t.after(async () => { m.db.close(); await rm(dir, { recursive: true, force: true }) })
  m.change(s => {
    s.sites = [{ id: 'a', keyFingerprint: 'a', name: '上游', provider: 'sub2api', origin: 'https://up.test',
      health: 'ok', unit: 'USD', balance: 7, balanceKind: 'wallet', periodDay: day, todayValue: 0,
      history: [{ day, value: 3, localValue: 3, reportedValue: 0, since: now }], estimatedSince: now,
      walletSpend: { history: [{ day, value: 8, at: now, since: new Date(2026, 10, 26).getTime() }] } }]
    s.profit = { origin: 'https://income.test', start: day, lastDay: day,
      days: { [day]: { revenue: 20, closed: false, costs: {} } } }
  })
  const row = () => displayState(m.state).profit.days[0]
  assert.equal(row().profit, 12)
  // Simulate an older saved ledger with an obsolete wallet deduction.
  const saved = structuredClone(m.state)
  Object.values(saved.profit.days[day].costs)[0].wallet = 18
  m.db.prepare('UPDATE workspace SET data=? WHERE id=1').run(JSON.stringify(saved))
  m.db.close()
  m = new Monitor(file, {})
  assert.equal(row().profit, 12)
  m.change(s => { delete s.sites[0].walletSpend })
  assert.deepEqual([row().cost, row().profit], [3, null])
  m.change(s => Object.assign(s.sites[0], { history: [], todayValue: null, estimatedSince: null }))
  assert.deepEqual([row().cost, row().profit, row().missing], [0, null, ['上游']])
})

test('SUB profit follows one wallet across Key handoffs and top-ups, keeping other accounts separate', async t => {
  const m = new Monitor(':memory:', { encryptStringAsync: async v => Buffer.from(v), decryptStringAsync: async v => ({ result: v.toString() }) })
  t.after(() => m.db.close())
  const now = new Date(2026, 10, 26, 0).getTime(), day = '2026-11-26'
  t.mock.timers.enable({ apis: ['Date'], now })
  let balance = 100, other = 50
  t.mock.method(globalThis, 'fetch', async (_, options) => Response.json({
    mode: 'unrestricted', balance: options.headers.Authorization === 'Bearer c' ? other : balance,
    usage: { today: { actual_cost: 1 } },
  }))
  m.change(s => { s.profit = { origin: 'https://income.test', start: day, lastDay: day,
    days: { [day]: { revenue: 100, closed: false, costs: {} } } } })
  const add = async (token, walletGroup) => {
    const { ticket } = await m.probe({ origin: 'https://wallet.test', provider: 'sub2api', token, walletGroup })
    return m.saveSite({ ticket, walletGroup, threshold: 0 })
  }
  const row = () => displayState(m.state).profit.days[0]
  const a = await add('a', 'A')
  assert.deepEqual([row().cost, row().reportedFallback], [1, true])
  balance = 90
  await m.poll(a)
  balance = 80
  const b = await add('b', 'A')
  assert.deepEqual([row().cost, row().profit], [20, 80])
  balance = 120
  await m.poll(a)
  balance = 115
  await m.poll(b)
  await m.poll(b)
  assert.deepEqual([row().cost, row().profit, row().reportedFallback, row().partialLocal], [25, 75, false, false])
  const c = await add('c', 'B')
  await m.poll(c)
  assert.equal(row().cost, 25) // A measured zero overrides this Key's reported one.
  other = 45
  await m.poll(c)
  assert.deepEqual([row().cost, row().profit], [30, 70])
})

test('profit prefers a per-site local reading, including zero, before using a reported fee', t => {
  const m = new Monitor(':memory:', {})
  t.after(() => m.db.close())
  const now = new Date(2026, 10, 26, 12).getTime(), day = '2026-11-26'
  t.mock.method(Date, 'now', () => now)
  m.change(s => {
    s.profit = { origin: 'https://income.test', start: day, lastDay: day,
      days: { [day]: { revenue: 100, closed: false, costs: {} } } }
    s.sites = [{ id: 'one', name: '上游', origin: 'https://up.test', accountId: 1, unit: 'CNY', health: 'ok',
      periodDay: day, balance: 20, todayValue: 9, history: [{ day, value: 9, reportedValue: 9, localValue: 3, since: new Date(2026, 10, 26).getTime() }] }]
  })
  const check = () => {
    const r = displayState(m.state).profit.days[0]
    return [r.cost, r.profit, r.reportedFallback]
  }
  assert.deepEqual(check(), [3, 97, false])
  m.change(s => { s.sites[0].history[0].localValue = 0 })
  assert.deepEqual(check(), [0, 100, false])
  m.change(s => { s.sites[0].history[0].since = now })
  assert.deepEqual(check(), [9, 91, true]) // A midday zero cannot overwrite the account's full-day spend.
  m.change(s => { s.sites[0].history[0].localValue = 11 })
  assert.deepEqual(check(), [11, null, false]) // Neither reading establishes an uncontested full-day cost.
  m.change(s => { s.sites[0].history[0].localValue = null })
  assert.deepEqual(check(), [9, 91, true])
})

test('backfill uses archived exchange rates and wallet coverage at both ends of each day', () => {
  const at = (d, h, m = 0) => new Date(2026, 10, d, h, m).getTime()
  const day = '2026-11-25', today = '2026-11-26', group = '["https://sub.test",""]'
  const w = { id: 'a', name: '共享钱包', provider: 'sub2api', origin: 'https://sub.test', keyFingerprint: 'a', periodDay: today,
    history: [], walletSpend: { history: [{ day, since: at(24, 23, 55), at: at(25, 23, 55), value: 10 }] } }
  const second = { ...w, id: 'b', keyFingerprint: 'b', walletSpend: { history: [{ day, since: at(25, 10), at: at(25, 23, 59), value: 30 }] } }
  const cost = { name: w.name, value: 1, group, rate: 7, final: true }
  const row = { revenue: 100, closed: true, costs: { [siteIdentity(w)]: { ...cost }, [siteIdentity(second)]: { ...cost } } }
  const state = { minutes: 15, sites: [w, second], profit: { origin: 'https://income.test', start: day, lastDay: today, days: { [day]: row } } }
  const calculate = () => {
    captureProfit(state, at(26, 20))
    const [r] = profitView(state.profit, at(26, 20)).days
    return [r.revenue, r.cost, r.profit]
  }
  assert.deepEqual(calculate(), [100, 70, 30])
  assert.deepEqual(calculate(), [100, 70, 30])
  row.costs[siteIdentity(w)].walletAt = at(25, 15)
  assert.equal(calculate()[2], null)
  row.estimateFromKnownCosts = true
  const [estimate] = profitView(state.profit, at(26, 20)).days
  assert.deepEqual([estimate.cost, estimate.profit, estimate.provisional], [210, -110, true])
  assert.deepEqual(estimate.subCoverageGaps, [{ name: second.name, since: at(25, 10) }])
  row.costs[siteIdentity(w)].walletAt = at(25, 23, 55)
  const [complete] = profitView(state.profit, at(26, 20)).days
  assert.deepEqual([complete.profit, complete.provisional, complete.subCoverageGaps], [30, false, []])
})

test('balance-only polling carries the last daily reading through a restart, recharge and month boundary', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'quotadesk-spend-'))
  const database = join(folder, 'wallet.sqlite')
  const crypto = { encryptStringAsync: async (v) => Buffer.from(v), decryptStringAsync: async (v) => ({ result: v.toString() }) }
  let monitor = new Monitor(database, crypto)
  t.after(async () => { monitor.db.close(); await rm(folder, { recursive: true, force: true }) })
  const at = (day, hour) => new Date(2026, 0, day, hour).getTime()
  let now = at(31, 17), balance = 100
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async () => Response.json({ balance }))
  const input = { provider: 'custom', origin: 'https://fixture.test/balance', token: 'a',
    custom: { balancePath: 'balance', auth: 'bearer', currency: 'USD' } }
  const { ticket } = await monitor.probe(input)
  const id = monitor.saveSite({ ticket, threshold: 0, fallbackRate: 7 })
  const site = () => monitor.state.sites[0]
  const read = async (day, hour, value) => {
    now = at(day, hour)
    balance = value
    await monitor.poll(id)
    return site().todayValue
  }
  assert.equal(site().todayValue, null)
  assert.equal(await read(31, 23, 90), 10)
  assert.equal(site().estimatedSince, at(31, 17))
  monitor.db.close()
  monitor = new Monitor(database, crypto)
  assert.equal(await read(32, 1, 83), 7)
  assert.equal(await read(32, 2, 133), 7)
  assert.equal(await read(32, 3, 128), 12)
  assert.equal(await read(32, 3, 128), 12)
  assert.equal(displayState(monitor.state).sites[0].todayValue, 84)
  assert.deepEqual(site().history.map(p => [p.day, p.value, p.localValue, p.reportedValue]),
    [['2026-01-31', 10, 10, null], ['2026-02-01', 12, 12, null]])
  assert.equal(await read(34, 10, 60), null)
  assert.equal(await read(34, 12, 56), 4)
  assert.equal(site().estimatedSince, at(34, 10))
  const replacement = await monitor.probe({ ...input, id, token: 'b' })
  monitor.saveSite({ id, ticket: replacement.ticket, threshold: 0, fallbackRate: 7 })
  assert.deepEqual([site().todayValue, site().history], [null, []])
})

test('New API independently tracks cumulative quota across recharges and a reported zero', async (t) => {
  const mon = new Monitor(':memory:', { encryptStringAsync: async (v) => Buffer.from(v), decryptStringAsync: async (v) => ({ result: v.toString() }) })
  t.after(() => mon.db.close())
  let quota = 500, used = 10, direct = 5
  t.mock.method(globalThis, 'fetch', async (input) => {
    const { pathname } = new URL(input)
    if (pathname === '/api/status') return Response.json({ success: true, data: { quota_display_type: 'USD', quota_per_unit: 2, enable_data_export: false } })
    if (pathname === '/api/user/self') return Response.json({ success: true, data: { id: 1, quota, used_quota: used } })
    return direct == null ? new Response(null, { status: 403 }) : Response.json({ success: true, data: { quota: direct } })
  })
  const { ticket } = await mon.probe({ origin: 'https://fixture.test', token: 'a' })
  const id = mon.saveSite({ ticket, threshold: 0 })
  direct = null
  used += 8
  quota += 90
  await mon.poll(id)
  assert.equal(mon.state.sites[0].todayValue, 4)
  direct = 0
  await mon.poll(id)
  const point = mon.state.sites[0].history.at(-1)
  assert.deepEqual([point.value, point.localValue, point.reportedValue], [4, 4, 0])
  assert.ok(mon.state.sites[0].estimatedSince)
})

test('SUB2API uses a shared wallet estimate once and replaces it with Key spend when available', async (t) => {
  const mon = new Monitor(':memory:', { encryptStringAsync: async (v) => Buffer.from(v), decryptStringAsync: async (v) => ({ result: v.toString() }) })
  t.after(() => mon.db.close())
  let balance = 100, usage = {}
  t.mock.method(globalThis, 'fetch', async (_url, options) => Response.json({ mode: 'unrestricted', balance, daily_usage: [],
    usage: options.headers.Authorization === 'Bearer b' ? usage : {} }))
  const ids = []
  for (const token of ['a', 'b']) {
    const { ticket } = await mon.probe({ provider: 'sub2api', origin: 'https://fixture.test', token })
    ids.push(mon.saveSite({ ticket, threshold: 0 }))
  }
  balance = 90
  for (const id of ids) await mon.poll(id)
  const amounts = () => displayState(mon.state).sites.map((s) => s.todayValue).filter(Number.isFinite)
  assert.deepEqual(amounts(), [10])
  assert.equal(displayState(mon.state).sites.filter((s) => s.walletSpendEstimate).length, 1)
  usage = { today: { actual_cost: 0 }, total: { actual_cost: 10 } }
  await mon.poll(ids[1])
  assert.equal(amounts().reduce((sum, n) => sum + n, 0), 10)
  usage = { total: { actual_cost: 13 } }
  await mon.poll(ids[1])
  assert.deepEqual(amounts(), [3])
})

test('SUB reports both daily readings, keeps wallet deductions at zero balance and reconciles backfilled history', async t => {
  const at = (d, h) => new Date(2026, 9, d, h).getTime()
  t.mock.timers.enable({ apis: ['Date'], now: at(5, 12) })
  const folder = await mkdtemp(join(tmpdir(), 'quotadesk-sub-spend-'))
  const database = join(folder, 'wallet.sqlite')
  const crypto = { encryptStringAsync: async v => Buffer.from(v), decryptStringAsync: async v => ({ result: v.toString() }) }
  let mon = new Monitor(database, crypto)
  t.after(async () => { mon.db.close(); await rm(folder, { recursive: true, force: true }) })
  let balance = 12, reported = 5, total = 100
  t.mock.method(globalThis, 'fetch', async url => {
    const day = new URL(url).searchParams.get('end_date')
    const daily_usage = [{ date: day, actual_cost: reported }]
    if (day === '2026-10-06') daily_usage.unshift({ date: '2026-10-05', actual_cost: 2 })
    return Response.json({ mode: 'unrestricted', balance, daily_usage, usage: { total: { actual_cost: total } } })
  })
  const { ticket } = await mon.probe({ provider: 'sub2api', origin: 'https://fixture.test', token: 'key' })
  const id = mon.saveSite({ ticket, threshold: 0, autoUsd: true, fallbackRate: 7 })
  mon.change(s => { s.profit = { origin: 'https://income.test', start: '2026-10-05', days: {} } })
  const view = () => displayState(mon.state)
  const readings = () => {
    const site = view().sites[0], point = site.history.at(-1)
    return [site.todayValue, point.localValue, point.reportedValue, view().profit.days[0].cost]
  }
  assert.deepEqual(readings(), [35, null, 35, 35])
  balance = 9
  reported = 0
  await mon.poll(id)
  assert.deepEqual(readings(), [21, 21, 0, 21])
  reported = 2
  await mon.poll(id)
  assert.deepEqual(readings(), [14, 21, 14, 21])
  balance = 0
  total++
  await mon.poll(id)
  assert.deepEqual(readings(), [84, 84, 14, 84])
  mon.db.close()
  mon = new Monitor(database, crypto)
  await mon.poll(id)
  assert.deepEqual(readings(), [84, 84, 14, 84])
  t.mock.timers.setTime(at(6, 1))
  balance = 20
  reported = 0
  await mon.poll(id)
  assert.deepEqual(readings(), [0, 0, 0, 0])
  const [prior] = view().sites[0].history
  assert.deepEqual([prior.day, prior.value, prior.localValue, prior.reportedValue], ['2026-10-05', 84, 84, 14])
  assert.equal(view().profit.days.find(r => r.day === '2026-10-05').cost, 84)
})

test('a quota-limited SUB Key measures its own quota when usage statistics stay at zero', async t => {
  const mon = new Monitor(':memory:', { encryptStringAsync: async v => Buffer.from(v), decryptStringAsync: async v => ({ result: v.toString() }) })
  t.after(() => mon.db.close())
  let used = 13
  t.mock.method(globalThis, 'fetch', async () => Response.json({ mode: 'quota_limited',
    quota: { used, remaining: 20 - used, limit: 20 }, usage: { total: { actual_cost: 0 }, today: { actual_cost: 0 } } }))
  const { ticket } = await mon.probe({ provider: 'sub2api', origin: 'https://quota.test', token: 'key' })
  const id = mon.saveSite({ ticket, threshold: 0 })
  used = 20
  await mon.poll(id)
  const site = displayState(mon.state).sites[0], point = site.history.at(-1)
  assert.deepEqual([site.balance, site.todayValue, point.reportedValue, point.localValue], [0, 7, 0, 7])
  assert.equal(site.walletSpendEstimate, false)
})

test('a transient wallet failure retries once, respects cooldowns across restart and clears on recovery', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'quotadesk-retry-'))
  const database = join(folder, 'wallet.sqlite')
  const crypto = {
    encryptStringAsync: async (token) => Buffer.from(token),
    decryptStringAsync: async (bytes) => ({ result: bytes.toString() }),
  }
  let mon = new Monitor(database, crypto)
  t.after(async () => { mon.db.close(); await rm(folder, { recursive: true, force: true }) })
  let now = Date.now(), failure = '', reads = 0
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async () => {
    reads++
    if (failure === 'timeout') throw new DOMException('fetch timed out', 'TimeoutError')
    if (failure === '503') return new Response(null, { status: 503 })
    if (failure === '429') return new Response(null, { status: 429, headers: { 'Retry-After': '1200' } })
    return Response.json({ mode: 'unrestricted', balance: 40, daily_usage: [] })
  })
  const { ticket } = await mon.probe({ origin: 'https://sample.test', token: 'fixture', provider: 'sub2api' })
  const id = mon.saveSite({ ticket, threshold: 0 })
  const site = () => mon.state.sites[0]
  const lastGood = site().checked
  now += 15 * 60000
  failure = 'timeout'
  await mon.sweep()
  assert.equal(site().health, 'retrying')
  assert.equal(site().issue.label, '请求超时')
  assert.equal(site().issue.retryAt, now + 30000)
  assert.deepEqual([site().checked, site().balance], [lastGood, 40])
  await assert.rejects(mon.refreshSite(id), /30 秒/)
  mon.db.close()
  mon = new Monitor(database, crypto)
  now += 29999
  await mon.sweep(true)
  assert.equal(reads, 2)
  failure = '429'
  now++
  await Promise.all([mon.sweep(), mon.sweep()])
  assert.equal(reads, 3)
  assert.deepEqual([site().health, site().issue.count, site().issue.label], ['offline', 2, '请求限流 429'])
  assert.match(site().logs[0].text, /HTTP 429.*连续失败 2 次/)
  now += 1200000 - 1
  await mon.sweep()
  await mon.sweep(true)
  assert.equal(reads, 3)
  failure = ''
  now++
  await mon.sweep()
  assert.deepEqual([site().health, site().issue, site().checked], ['ok', undefined, now])
  failure = '503'
  now += 15 * 60000
  await mon.sweep()
  assert.deepEqual([site().health, site().issue.count, site().issue.label], ['retrying', 1, '服务暂不可用 503'])
  failure = ''
  now += 30000
  await mon.sweep()
  assert.equal(site().health, 'ok')
  assert.equal(site().checked, now)
})

test('New API reports the 429 cooldown even when its parallel configuration check fails first', async (t) => {
  const until = new Date(Math.ceil(Date.now() / 1000) * 1000 + 120000).toUTCString()
  t.mock.method(globalThis, 'fetch', async (url) => url.endsWith('/api/status')
    ? new Response(null, { status: 503 })
    : new Response(null, { status: 429, headers: { 'Retry-After': until } }))
  await assert.rejects(querySite({ origin: 'https://sample.test', token: 'fixture' }), (err) => {
    assert.equal(err.label, '请求限流 429')
    assert.equal(err.retryAt, Date.parse(until))
    assert.match(err.message, /余额查询.*限流/)
    return true
  })
})

test('403 access pages and browser challenges are distinguished from API permission failures', async (t) => {
  let headers
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403, headers }))
  for (const [responseHeaders, message, authFailure] of [
    [{ 'content-type': 'text/html; charset=UTF-8', server: 'cloudflare' }, /访问限制网页/, false],
    [{ 'cf-mitigated': 'challenge' }, /Cloudflare 要求浏览器验证/, false],
    [{ 'content-type': 'application/json', server: 'cloudflare' }, /权限不足/, true],
  ]) {
    headers = responseHeaders
    await assert.rejects(requestJson('https://sample.test', {}, '余额查询'), (err) => {
      assert.equal(err.status, 403)
      assert.equal(err.authFailure, authFailure)
      assert.match(err.message, message)
      return true
    })
  }
})

test('transport errors expose safe causes while certificate problems require attention immediately', async (t) => {
  let code
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('sensitive upstream details', { cause: Object.assign(Error('sensitive'), { code }) })
  })
  for (const [cause, label, transient] of [
    ['ENOTFOUND', 'DNS 解析失败', true], ['UND_ERR_CONNECT_TIMEOUT', '请求超时', true],
    ['ECONNRESET', '网络连接中断', true], ['ECONNREFUSED', '连接被拒绝', true],
    ['CERT_HAS_EXPIRED', '证书验证失败', false],
  ]) {
    code = cause
    await assert.rejects(requestJson('https://sample.test', {}, '站点配置'), (err) => {
      assert.deepEqual([err.label, err.transient], [label, transient])
      assert.ok(!err.message.includes('sensitive'))
      return true
    })
  }
})

test('Chromium proxy failures and cancelled redirects retain actionable descriptions', async (t) => {
  let message
  t.mock.method(globalThis, 'fetch', async () => { throw Error(message) })
  for (const [reason, expected] of [
    ['net::ERR_PROXY_CONNECTION_FAILED', /系统代理连接失败/],
    ['net::ERR_CERT_AUTHORITY_INVALID', /证书验证失败/],
    ['Redirect was cancelled', /请填写最终的站点网址/],
  ]) {
    message = reason
    await assert.rejects(requestJson('https://sample.test', {}, '余额查询'), expected)
  }
})

test('existing offline sites show the recorded cause and keep the observed sequence of failures', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'quotadesk-legacy-issue-'))
  const database = join(folder, 'wallet.sqlite')
  let mon = new Monitor(database, {})
  t.after(async () => { mon.db.close(); await rm(folder, { recursive: true, force: true }) })
  const checked = Date.now() - 900000, tried = checked + 60000
  const old = { health: 'offline', checked, tried, logs: [{ at: tried, text: '余额查询：HTTP 503' }] }
  mon.change((s) => s.sites.push(old, { ...old, logs: [...old.logs, { at: tried - 1, text: '站点配置：HTTP 503' }] }))
  mon.db.close()
  mon = new Monitor(database, {})
  assert.deepEqual(mon.state.sites.map((s) => [s.health, s.issue.count, s.issue.label]), [
    ['retrying', 1, '服务暂不可用 503'], ['offline', 2, '服务暂不可用 503'],
  ])
})

test('SUB keys retain independent spend and one shared wallet across refresh, conversion, restart and regrouping', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'quotadesk-sub-'))
  const database = join(folder, 'keys.sqlite')
  const crypto = {
    encryptStringAsync: async (s) => Buffer.from(s),
    decryptStringAsync: async (b) => ({ result: b.toString() }),
  }
  let mon = new Monitor(database, crypto)
  t.after(async () => { mon.db.close(); await rm(folder, { recursive: true, force: true }) })
  let wallet = 50, invalid = false
  t.mock.method(globalThis, 'fetch', async (input, opts) => {
    const url = new URL(input)
    assert.equal(url.pathname, '/relay/v1/usage')
    assert.equal(opts.redirect, 'manual')
    assert.equal(opts.headers['New-Api-User'], undefined)
    assert.equal(url.searchParams.get('days'), '31')
    if (invalid) return Response.json({ error: opts.headers.Authorization }, { status: 401 })
    const spend = opts.headers.Authorization === 'Bearer sk-fixture-A' ? 2 : 3
    return Response.json({ mode: 'unrestricted', isValid: true, balance: wallet, unit: 'USD',
      daily_usage: [{ date: url.searchParams.get('end_date'), requests: 4, actual_cost: spend, cost: 7 }],
      usage: { total: { requests: 7, actual_cost: spend + 1 } },
      model_stats: [{ model: 'model-A', actual_cost: spend, input_tokens: 5 }] })
  })
  const probe = (key, suffix = '') => mon.probe({ provider: 'sub2api', origin: 'https://example.test/relay' + suffix, token: key })
  const a = mon.saveSite({ ticket: (await probe('sk-fixture-A', '/key-usage')).ticket, threshold: 0 })
  const b = mon.saveSite({ ticket: (await probe('sk-fixture-B', '/v1/')).ticket, threshold: 0 })
  const duplicate = await probe('sk-fixture-A', '/v1/usage')
  assert.throws(() => mon.saveSite({ ticket: duplicate.ticket, walletGroup: 'different', threshold: 0 }), /Key 已经添加/)
  assert.throws(() => mon.saveSite({ ticket: duplicate.ticket, id: b, threshold: 0 }), /Key 已经添加/)
  const view = () => displayState(mon.state)
  assert.deepEqual(view().wallets, [{ unit: 'CNY', value: 50, rmb: 50 }])
  assert.deepEqual(view().sites.map((s) => [s.todayValue, s.monthValue]), [[2, 2], [3, 3]])
  assert.equal(view().sites[0].keyUsage.models[0].input, 5)
  assert.ok(!JSON.stringify(view()).includes('sk-fixture'))
  await mon.setAutoUsd({ id: a, enabled: true, fallbackRate: 7 })
  wallet = 40
  await mon.poll(b)
  assert.deepEqual(view().wallets, [{ unit: 'CNY', value: 280, rmb: 280 }])
  assert.equal(view().sites[0].todayValue, 14)
  assert.equal(view().sites[0].keyUsage.daily[0].actual, 2)
  mon.db.close()
  mon = new Monitor(database, crypto)
  await mon.updateSite({ id: b, walletGroup: '第二个账户' })
  assert.deepEqual(view().wallets, [{ unit: 'CNY', value: 350, rmb: 350 }, { unit: 'CNY', value: 40, rmb: 40 }])
  await mon.updateSite({ id: b, walletGroup: '默认账户' })
  assert.equal(view().wallets.length, 1)
  await mon.updateSite({ id: a, remove: true })
  assert.deepEqual(view().wallets, [{ unit: 'CNY', value: 40, rmb: 40 }])
  invalid = true
  await mon.poll(b)
  assert.equal(view().sites[0].health, 'invalid')
  assert.equal(view().sites[0].balance, 40)
  assert.ok(!JSON.stringify(view()).includes('sk-fixture'))
})

test('account balance uses only wallet observations in the same group, including probes and manual refresh', async (t) => {
  const monitor = new Monitor(':memory:', {
    encryptStringAsync: async (token) => Buffer.from(token),
    decryptStringAsync: async (bytes) => ({ result: bytes.toString() }),
  })
  t.after(() => monitor.db.close())
  let wallet = 42, walletReads = 0
  t.mock.method(globalThis, 'fetch', async (_url, { headers }) => {
    if (headers.Authorization === 'Bearer wallet-key') {
      walletReads++
      return Response.json({ mode: 'unrestricted', balance: wallet })
    }
    return Response.json({ mode: 'quota_limited', quota: { used: 19, limit: 20, remaining: 1 } })
  })
  const input = { origin: 'https://account.test', provider: 'sub2api' }
  const probe = (token, options) => monitor.probe({ ...input, token, ...options })
  const save = (p) => monitor.saveSite({ ticket: p.ticket, threshold: 5 })
  const first = await probe('limited-key')
  assert.deepEqual([first.accountBalance, first.balance], [null, 1])
  const id = save(first)
  const view = () => displayState(monitor.state)
  assert.equal(view().unreadWalletCount, 1)
  assert.equal(monitor.state.notices.length, 0)
  const source = save(await probe('wallet-key'))
  assert.equal((await probe('another-key')).accountBalance, 42)
  assert.equal((await probe('replacement', { id: source })).accountBalance, null)
  assert.equal((await probe('another-key', { walletGroup: '独立账户' })).accountBalance, null)
  assert.equal(view().unreadWalletCount, 0)
  assert.equal(view().wallets.length, 1)
  assert.deepEqual(view().sites.map((s) => s.accountBalance), [42, 42])
  wallet = 0
  await monitor.refreshSite(id)
  assert.equal(walletReads, 2)
  assert.deepEqual(view().sites.map((s) => s.accountBalance), [0, 0])
  assert.equal(view().sites[0].walletSourceId, source)
  assert.equal(view().sites[0].walletChecked, view().sites[1].checked)
  assert.deepEqual(monitor.state.notices.map((n) => n.siteId), [source])
  assert.equal(monitor.state.notices[0].unit, 'CNY')
  await monitor.updateSite({ id, walletGroup: '第二个账户' })
  assert.equal(view().sites[0].accountBalance, null)
  assert.equal(view().unreadWalletCount, 1)
  await monitor.updateSite({ id, walletGroup: '' })
  await monitor.updateSite({ id: source, remove: true })
  assert.equal(view().sites[0].accountBalance, null)
  assert.equal(view().sites[0].balance, 1)
})

test('SUB quotas, subscription and rate windows expose key spend without creating wallets or false zero balances', async (t) => {
  const gateway = { origin: 'https://fixture.test', token: 'fixture' }
  const now = new Date(2026, 0, 31, 12)
  let body
  t.mock.method(globalThis, 'fetch', async (input) => {
    const params = new URL(input).searchParams
    assert.equal(params.get('start_date'), '2026-01-01')
    assert.equal(params.get('end_date'), '2026-01-31')
    assert.ok(params.get('timezone'))
    return Response.json(body)
  })
  body = { mode: 'quota_limited', quota: { used: 7, limit: 10, remaining: 3 },
    daily_usage: [{ date: '2026-01-01', actual_cost: 0.5, cost: 8 }, { date: '2026-01-31', actual_cost: 0 }] }
  const quota = await querySub2Api(gateway, now)
  assert.deepEqual([quota.balanceKind, quota.balance, quota.monthValue, quota.todayValue], ['quota', 3, 0.5, 0])
  body = { mode: 'quota_limited', rate_limits: [{ window: '5h', used: 1, limit: 2, remaining: 1 }] }
  const window = await querySub2Api(gateway, now)
  assert.deepEqual([window.balance, window.monthValue, window.todayValue, window.keyUsage.limits[0].used], [null, null, null, 1])
  const monitor = new Monitor(':memory:', {})
  t.after(() => monitor.db.close())
  monitor.tickets.set('window', { origin: gateway.origin, provider: 'sub2api', keyFingerprint: 'key-one',
    data: window, at: now.getTime(), expires: Date.now() + 60000, cipher: Buffer.from('fixture') })
  monitor.saveSite({ ticket: 'window', threshold: 20, autoUsd: true, fallbackRate: 7 })
  assert.equal(displayState(monitor.state).sites[0].balance, null)
  assert.equal(monitor.state.notices.length, 0)
  body = { mode: 'unrestricted', remaining: -1, subscription: {}, usage: { today: { actual_cost: 0.5 } },
    model_stats: [{ model: 'A', actual_cost: 2.5 }] }
  const sub = await querySub2Api(gateway, now)
  assert.deepEqual([sub.keyUsage.unlimited, sub.balance, sub.monthValue, sub.todayValue], [true, null, 2.5, 0.5])
  assert.deepEqual(displayState({ sites: [quota, window, sub].map((s) => ({ ...s, provider: 'sub2api' })) }).wallets, [])
  body = { mode: 'unrestricted', balance: 0, daily_usage: [{ date: '2026-01-31', cost: 12 }] }
  const partial = await querySub2Api(gateway, now)
  assert.deepEqual([partial.balance, partial.todayValue, partial.monthValue, partial.keyUsage.daily[0].cost], [0, null, null, 12])
  body = { mode: 'unrestricted', balance: 0, daily_usage: [] }
  assert.equal((await querySub2Api(gateway, now)).monthValue, 0)
  body = { mode: 'unrestricted', balance: 'error' }
  await assert.rejects(querySub2Api(gateway, now), /无效的钱包余额/)
})

test('global threshold applies across units and restarts while preserving individual thresholds', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'quotadesk-threshold-'))
  const database = join(folder, 'wallet.sqlite')
  const deliveries = []
  function open() {
    const mon = new Monitor(database, {}, undefined, async (_cfg, _secret, msg) => deliveries.push(msg))
    t.mock.method(mon, 'dispatch', () => {})
    return mon
  }
  let mon = open()
  t.after(async () => {
    mon.db.close()
    await rm(folder, { recursive: true, force: true })
  })
  mon.change((s) => {
    delete s.globalThreshold // Simulate a workspace created before the unified setting.
    s.mail = { ...emptyMail, enabled: true, to: 'test@example.test' }
    const add = (id, unit, balance, threshold, paused = false, health = 'ok') =>
      s.sites.push({ id, name: id, unit, balance, threshold, paused, health, low: false, logs: [], history: [] })
    add('usd', 'USD', 39.48, 20)
    add('points', '积分@fixture', 33.83, 10)
    add('equal', 'CNY', 40, 5)
    add('paused', 'USD', 8, 4, true)
    add('offline', 'USD', 5, 3, false, 'offline')
  })
  mon.db.close()
  mon = open()
  assert.equal(mon.state.globalThreshold, null)
  for (const invalid of [-1, NaN, Infinity, '40']) {
    assert.throws(() => mon.preferences({ globalThreshold: invalid }), /阈值/)
  }
  assert.equal(mon.state.notices.length, 0)
  mon.preferences({ globalThreshold: 40 })
  assert.deepEqual(mon.state.sites.map((s) => s.low), [true, true, false, false, false])
  assert.deepEqual(mon.state.notices.map((n) => [n.sourceUnit, n.unit, n.threshold]),
    [['积分@fixture', 'CNY', 40], ['USD', 'CNY', 40]])
  await mon.drain()
  assert.equal(deliveries.length, 2)
  mon.preferences({ globalThreshold: 40 })
  mon.preferences({ globalThreshold: 39.9 })
  await mon.drain()
  assert.equal(deliveries.length, 2)
  await assert.rejects(mon.updateSite({ id: 'usd', threshold: 9 }), /统一预警金额/)
  const at = Date.now()
  function ticket(id) {
    mon.tickets.set(id, { origin: 'https://example.test', userId: '', data: {
      unit: 'USD', accountId: 7, balance: 30, history: [], usageNote: '',
    }, cipher: Buffer.from('fixture'), at, expires: at + 60000 })
  }
  ticket('add')
  const id = mon.saveSite({ ticket: 'add', name: 'new', threshold: 3 })
  assert.equal(mon.state.notices[0].threshold, 39.9)
  mon.preferences({ globalThreshold: 50 })
  ticket('replace')
  mon.saveSite({ ticket: 'replace', name: 'new', threshold: 50, id })
  assert.equal(mon.state.sites.find((s) => s.id === id).threshold, 39.9)
  mon.db.close()
  mon = open()
  assert.equal(mon.state.globalThreshold, 50)
  mon.preferences({ globalThreshold: 0 })
  assert.ok(mon.state.notices.every((n) => n.closed))
  assert.ok(mon.state.sites.every((s) => !s.low))
  await mon.drain()
  assert.equal(deliveries.length, 2)
  mon.preferences({ globalThreshold: null })
  assert.deepEqual(mon.state.sites.map((s) => s.threshold), [20, 10, 5, 4, 3, 39.9])
  assert.deepEqual(mon.state.notices.filter((n) => !n.closed).map((n) => n.siteId), [id])
})

// Local fixtures use the JSON envelopes, quota units and inclusive time boundaries of New API.
test('wallet reads, optional usage, persistent alert cycles and token replacement', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'quotadesk-test-')),
    database = join(folder, 'wallet.sqlite')
  let quota = 700000,
    usageAllowed = true,
    tokenValid = true,
    brokenBalance = false,
    kind = 'CNY',
    received = 0,
    accessCount = 0,
    block
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost')
    const respond = (data) => res.end(JSON.stringify({ success: true, data }))
    if (u.pathname === '/api/status') {
      assert.equal(req.headers.authorization, undefined)
      return respond({
        quota_display_type: kind,
        quota_per_unit: 500000,
        usd_exchange_rate: 7,
        custom_currency_symbol: '点',
        custom_currency_exchange_rate: 3,
        enable_data_export: true,
      })
    }
    assert.equal(req.headers.authorization, 'Bearer local-fixture')
    assert.equal(req.headers['new-api-user'], '42')
    if (!tokenValid) {
      res.writeHead(401)
      return res.end()
    }
    if (u.pathname === '/api/user/self') {
      accessCount++
      if (block) await block
      return respond({ id: 42, quota: brokenBalance ? null : quota })
    }
    if (!usageAllowed) {
      res.writeHead(403)
      return res.end()
    }
    if (u.pathname === '/api/log/self/stat') {
      assert.equal(u.searchParams.get('type'), '2')
      assert.ok(+u.searchParams.get('end_timestamp') >= +u.searchParams.get('start_timestamp'))
      return respond({ quota: 50000 })
    }
    if (u.pathname === '/api/data/self')
      return respond([{ created_at: Math.floor(Date.now() / 1000) - 86400, quota: 25000 }])
    res.writeHead(404)
    res.end()
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const crypto = {
    encryptStringAsync: async (s) => Buffer.from('fixture:' + s),
    decryptStringAsync: async (b) => ({ result: b.toString().slice(8) }),
  }
  const send = async (c, secret, msg) => {
    assert.equal(secret, 'mail-pass')
    assert.equal(msg.to, 'me@example.com')
    received++
  }
  let mon = new Monitor(database, crypto, undefined, send)
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    mon.db.close()
    await rm(folder, { recursive: true, force: true })
  })
  const input = { origin, token: 'local-fixture', userId: '42' }
  assert.equal(siteAddress(origin + '/api/'), origin)
  const test = await mon.probe(input)
  assert.ok(Math.abs(test.balance - 9.8) < 1e-10)
  assert.ok(!JSON.stringify(test).includes('local-fixture'))
  const id = mon.saveSite({ ticket: test.ticket, threshold: 5, name: '本地站点' })
  const cfg = {
    ...emptyMail,
    enabled: true,
    host: 'smtp.example.com',
    from: 'me@example.com',
    to: 'me@example.com',
    account: 'local',
  }
  await mon.configure({ config: cfg, secret: 'mail-pass' })
  quota = 200000
  await Promise.all([mon.poll(id), mon.poll(id)])
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(received, 1)
  assert.equal(mon.state.notices[0].delivery, 'sent')
  assert.equal(mon.state.sites[0].todayValue, 0.7)
  assert.equal(mon.state.sites[0].monthValue, 0.7)
  await mon.poll(id)
  assert.equal(received, 1)
  assert.ok(!JSON.stringify(mon.state).includes('mail-pass'))
  mon.db.close()
  mon = new Monitor(database, crypto, undefined, send)
  await mon.poll(id)
  assert.equal(received, 1)
  tokenValid = false
  const last = mon.state.sites[0].checked
  await mon.poll(id)
  assert.equal(mon.state.sites[0].checked, last)
  assert.equal(mon.state.sites[0].health, 'invalid')
  tokenValid = true
  brokenBalance = true
  await mon.poll(id)
  assert.equal(mon.state.sites[0].checked, last)
  brokenBalance = false
  usageAllowed = false
  quota = 800000
  await mon.poll(id)
  assert.equal(mon.state.sites[0].usage, false)
  assert.ok(Math.abs(mon.state.sites[0].todayValue - 7) < 1e-10)
  assert.ok(mon.state.sites[0].estimatedSince)
  assert.ok(mon.state.notices[0].closed)
  quota = 150000
  await mon.poll(id)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(received, 2)
  let release
  block = new Promise((r) => {
    release = r
  })
  const slow = mon.poll(id)
  await new Promise((r) => setTimeout(r, 15))
  await mon.updateSite({ id, paused: true })
  release()
  block = null
  await slow
  const count = accessCount
  await mon.sweep(true)
  assert.equal(accessCount, count)
  kind = 'CUSTOM'
  await mon.updateSite({ id, paused: false })
  assert.equal(mon.state.sites[0].threshold, 0)
  assert.equal(mon.state.sites[0].unit, '点@' + origin)
  await assert.rejects(
    mon.configure({ config: { ...cfg, host: 'different.example.com' }, secret: '' }),
    /填写/,
  )
  const duplicate = await mon.probe(input)
  assert.throws(
    () => mon.saveSite({ ticket: duplicate.ticket, name: '同一帐号', threshold: 1 }),
    /已经添加/,
  )
  await mon.updateSite({ id, remove: true })
  assert.equal(mon.state.sites.length, 0)
  assert.equal(await mon.secret(id), '')
})

test('New API site edits can rotate the key, change the user ID, and switch accounts in place', async (t) => {
  const mon = new Monitor(':memory:', {
    encryptStringAsync: async (s) => Buffer.from(s),
    decryptStringAsync: async (b) => ({ result: b.toString() }),
  })
  t.after(() => mon.db.close())
  const origin = 'https://credentials.test'
  const reads = []
  t.mock.method(globalThis, 'fetch', async (input, { headers }) => {
    const url = new URL(input)
    assert.equal(url.origin, origin)
    const ok = (data) => Response.json({ success: true, data })
    if (url.pathname === '/api/status') return ok({ quota_display_type: 'USD', quota_per_unit: 100 })
    const id = headers.Authorization === 'Bearer second-account' ? 22 : 11
    if (url.pathname === '/api/user/self') {
      reads.push([headers.Authorization, headers['New-Api-User']])
      return ok({ id, quota: id === 11 ? 700 : 200 })
    }
    if (id === 22) return new Response(null, { status: 403 })
    return ok(url.pathname === '/api/data/self' ? [] : { quota: 300 })
  })
  const probe = (input) => mon.probe({ origin, ...input })
  const save = (p, id) => mon.saveSite({ id, ticket: p.ticket, name: '上游', threshold: 10 })
  const id = save(await probe({ token: 'first-account' }))
  const site = () => mon.state.sites[0]
  const oldNoticeId = mon.state.notices[0].id
  const stale = await probe({ id, token: '', userId: '' })
  save(await probe({ id, token: '', userId: '11' }), id)
  assert.deepEqual(reads.at(-1), ['Bearer first-account', '11'])
  assert.equal(site().userId, '11')
  save(await probe({ id, token: 'rotated', userId: '11' }), id)
  assert.deepEqual(reads.at(-1), ['Bearer rotated', '11'])
  assert.equal(await mon.secret(id), 'rotated')
  assert.equal(site().todayValue, 3)
  assert.deepEqual(mon.state.notices.map(n => n.id), [oldNoticeId])
  assert.throws(() => save(stale, id), /过期/)
  const before = reads.length
  await assert.rejects(probe({ id, origin: 'https://another.test', token: '' }), /重新填写/)
  assert.equal(reads.length, before)
  await assert.rejects(probe({ id, token: 'second-account', userId: '11' }), /不一致/)
  assert.equal(await mon.secret(id), 'rotated')
  const other = save(await probe({ token: 'second-account', userId: '22' }))
  const change = await probe({ id, token: 'second-account', userId: '22' })
  assert.throws(() => save(change, id), /已经添加/)
  assert.equal(site().accountId, 11)
  await mon.updateSite({ id: other, remove: true })
  assert.equal(save(change, id), id)
  assert.deepEqual([site().accountId, site().userId, site().balance, site().todayValue, site().history],
    [22, '22', 2, null, []])
  assert.ok(mon.state.notices.find(n => n.id === oldNoticeId).closed)
  assert.equal(mon.state.notices.filter(n => !n.closed).length, 1)
  await mon.poll(id)
  assert.deepEqual(reads.at(-1), ['Bearer second-account', '22'])
})

test('changing a deployment requires its key and starts a separate wallet even for the same account ID', async (t) => {
  const mon = new Monitor(':memory:', { encryptStringAsync: async s => Buffer.from(s),
    decryptStringAsync: async b => ({ result: b.toString() }) })
  t.after(() => mon.db.close())
  const day = '2026-12-08'
  let now = new Date(day + 'T10:00:00').getTime()
  t.mock.method(Date, 'now', () => now)
  const original = 'https://old.test', destination = 'https://new.test'
  let oldQuota = 800, newQuota = 200
  const reads = []
  t.mock.method(globalThis, 'fetch', async (input, { headers }) => {
    const { origin, pathname } = new URL(input)
    reads.push(origin)
    const ok = data => Response.json({ success: true, data })
    if (pathname === '/api/status') return ok({ quota_display_type: 'USD', quota_per_unit: 100 })
    if (headers.Authorization !== (origin === original ? 'Bearer old-key' : 'Bearer new-key'))
      return new Response(null, { status: 401 })
    if (pathname === '/api/user/self') return ok({ id: 1, quota: origin === original ? oldQuota : newQuota })
    return new Response(null, { status: 403 })
  })
  const save = (p, id) => mon.saveSite({ id, ticket: p.ticket, threshold: 10, name: '上游' })
  const id = save(await mon.probe({ origin: original, token: 'old-key' }))
  mon.change(s => { s.profit = { origin: 'https://income.test', days: {}, start: day } })
  const firstNotice = mon.state.notices[0].id
  oldQuota = 700
  now += 60_000
  await mon.poll(id)
  const count = reads.length
  await assert.rejects(mon.probe({ id, origin: destination, token: '' }), /重新填写/)
  assert.equal(reads.length, count)
  await assert.rejects(mon.probe({ id, origin: destination, token: 'wrong-key' }))
  assert.equal(await mon.secret(id), 'old-key')
  const unbound = await mon.probe({ origin: destination, token: 'new-key' })
  assert.throws(() => save(unbound, id), /重新测试/)
  const edit = await mon.probe({ id, origin: destination, token: 'new-key' })
  assert.equal(mon.state.sites[0].origin, original)
  assert.equal(save(edit, id), id)
  assert.equal(mon.state.sites.length, 1)
  assert.equal(mon.state.sites[0].origin, destination)
  assert.equal(mon.state.sites[0].todayValue, null)
  assert.ok(mon.state.notices.find(n => n.id === firstNotice).closed)
  newQuota = 100
  now += 60_000
  await mon.poll(id)
  assert.equal(reads.at(-1), destination)
  assert.equal(mon.state.sites[0].todayValue, 1)
  const costs = Object.values(mon.state.profit.days[day].costs)
  assert.deepEqual(costs.map(c => [c.inactive, c.opening, c.balance, c.value]), [[true, 8, 7, 1], [false, 2, 1, 1]])
})

test('confirmed New API domain migrations keep the original key, wallet, top-ups and daily cost across a restore', async t => {
  const crypto = { encryptStringAsync: async s => Buffer.from(s), decryptStringAsync: async b => ({ result: b.toString() }) }
  const mon = new Monitor(':memory:', crypto), restored = new Monitor(':memory:', crypto)
  t.after(() => { mon.db.close(); restored.db.close() })
  const day = '2026-12-08', origin = 'https://original.test', destination = 'https://renamed.test'
  let now = new Date(day + 'T23:48:00').getTime(), balance = 100, accountId = 12, unit = 'TOKENS'
  t.mock.method(Date, 'now', () => now)
  const reads = []
  t.mock.method(globalThis, 'fetch', async (input, { headers }) => {
    const url = new URL(input), ok = data => Response.json({ success: true, data })
    if (url.pathname === '/api/status') return ok({ quota_display_type: unit, quota_per_unit: 1 })
    assert.equal(headers.Authorization, 'Bearer unchanged')
    if (url.pathname === '/api/user/self') {
      reads.push(url.origin)
      return ok({ id: accountId, quota: balance })
    }
    return new Response(null, { status: 403 })
  })
  const save = (probe, id) => mon.saveSite({ ticket: probe.ticket, id, name: '上游', threshold: 200 })
  const id = save(await mon.probe({ origin, token: 'unchanged' }))
  mon.change(s => {
    s.profit = { origin: 'https://income.test', userId: '', revision: 1, checked: now, days: {}, start: day }
    mon.putSecret('profit-source', Buffer.from('admin'))
  })
  const key = displayState(mon.state).sites[0].ledgerWalletKey
  const rule = { kind: 'multiplier', value: 2 }
  setWalletTopUp(mon, { mode: 'add', day, key, previous: 0, paid: 50, rule })
  mon.change(s => { s.profit.days[day].revenue = 90 })
  const migration = { id, origin: destination, migrateFrom: origin, token: '' }
  now += 60_000
  balance = 180
  accountId = 99
  await assert.rejects(mon.probe(migration), /账户 ID/)
  accountId = 12
  unit = 'USD'
  await assert.rejects(mon.probe(migration), /余额单位/)
  unit = 'TOKENS'
  const stale = await mon.probe(migration)
  assert.equal(save(await mon.probe(migration), id), id)
  assert.throws(() => save(stale, id), /过期/)
  assert.equal(reads.at(-1), destination)
  assert.equal(await mon.secret(id), 'unchanged')
  assert.equal(mon.state.notices.length, 1)
  const view = profitView(mon.state.profit, now).days[0]
  assert.equal(view.wallets.length, 1)
  assert.deepEqual([view.wallets[0].key, view.wallets[0].opening, view.wallets[0].balance, view.cashPaid, view.cost, view.profit],
    [key, 100, 180, 50, 15, 75])
  for (const address of [origin, destination]) {
    const duplicate = await mon.probe({ origin: address, token: 'unchanged' })
    assert.throws(() => save(duplicate), /已经添加/)
  }
  const { bytes } = await exportConfig(mon, 'test-passphrase')
  await importConfig(restored, bytes, 'test-passphrase', true, 'restore')
  assert.deepEqual(restored.state.profit.walletRules[key], rule)
  balance = 160
  now += 5 * 60_000
  await restored.poll(id)
  assert.equal(reads.at(-1), destination)
  assert.equal(restored.state.profit.days[day].costs[key].value, 30)
  now += 10 * 60_000
  balance = 156
  await restored.poll(id)
  const next = profitView(restored.state.profit, now).days[0]
  assert.deepEqual(next.wallets.map(w => [w.key, w.opening, w.rate, w.value]), [[key, 160, 0.75, 3]])
})

test('opt-in USD conversion uses the site rate for display, usage and low-balance notices', async (t) => {
  const mon = new Monitor(':memory:', { encryptStringAsync: async () => Buffer.from('sample'),
    decryptStringAsync: async () => ({ result: 'fixture' }) })
  t.after(() => mon.db.close())
  let rate = 7
  t.mock.method(globalThis, 'fetch', async (input) => {
    const path = new URL(input).pathname
    const data = path === '/api/status'
      ? { quota_display_type: 'USD', quota_per_unit: 100, usd_exchange_rate: rate, enable_data_export: false }
      : path === '/api/user/self' ? { id: 1, quota: 300 } : { quota: 50 }
    return Response.json({ success: true, data })
  })
  const input = { origin: 'https://fixture.test', token: 'fixture' }
  const probe = await mon.probe(input)
  assert.deepEqual([probe.balance, probe.usdPerUnit, probe.usdRate], [3, 1, 7])
  const id = mon.saveSite({ ticket: probe.ticket, threshold: 20, autoUsd: true })
  const view = () => displayState(mon.state).sites[0]
  assert.deepEqual([view().balance, view().todayValue, view().monthValue, view().history.at(-1).value], [21, 3.5, 3.5, 3.5])
  assert.equal(mon.state.notices.length, 0)
  rate = 6
  await mon.poll(id)
  assert.deepEqual([view().balance, view().todayValue, mon.state.sites[0].balance], [18, 3, 3])
  assert.deepEqual([mon.state.notices[0].balance, mon.state.notices[0].unit], [18, 'CNY'])
  rate = null
  await mon.poll(id)
  assert.deepEqual([view().health, view().balance], ['offline', 18])
  const replacement = await mon.probe(input)
  assert.throws(() => mon.saveSite({ id, ticket: replacement.ticket, threshold: 20, autoUsd: true }), /汇率/)
  mon.saveSite({ id, ticket: replacement.ticket, threshold: 20, autoUsd: true, fallbackRate: 8 })
  assert.equal(view().balance, 24)
  assert.ok(mon.state.notices[0].closed)
  const reset = await mon.probe(input)
  mon.saveSite({ id, ticket: reset.ticket, threshold: 20, autoUsd: false })
  assert.deepEqual([view().balance, view().todayValue], [3, 0.5])

  // Existing profiles can predate the cached exchange-rate fields.
  mon.change((state) => {
    delete state.sites[0].usdPerUnit
    delete state.sites[0].usdRate
  })
  await assert.rejects(mon.setAutoUsd({ id, enabled: true }), /汇率/)
  assert.equal(view().balance, 3)
  rate = 7
  await mon.setAutoUsd({ id, enabled: true })
  assert.deepEqual([view().id, view().balance, view().todayValue, view().low], [id, 21, 3.5, false])
  await mon.setAutoUsd({ id, enabled: false })
  assert.deepEqual([view().balance, view().todayValue, view().low], [3, 0.5, true])
  mon.change((state) => { state.sites[0].usdRate = null })
  await mon.setAutoUsd({ id, enabled: true, fallbackRate: 8 })
  assert.equal(view().balance, 24)
  assert.equal(mon.state.sites.length, 1)
})

test('Resend uses the original alert id for retries and surfaces provider rejection', async (t) => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options })
    return { ok: calls.length === 2, status: calls.length === 2 ? 200 : 429 }
  })
  const cfg = { ...emptyMail, provider: 'resend', from: 'from@example.test' }
  const msg = { subject: '低余额', text: '测试', to: 'to@example.test', id: 'alert-fixture' }
  await assert.rejects(deliver(cfg, 'test-value', msg), /429/)
  await deliver(cfg, 'test-value', msg)
  assert.equal(calls[0].url, 'https://api.resend.com/emails')
  assert.deepEqual(calls[0], calls[1])
  assert.equal(calls[1].options.headers['Idempotency-Key'], 'alert-fixture')
  assert.deepEqual(JSON.parse(calls[1].options.body).to, ['to@example.test'])
})

test('test mail validates the entire list and independently attempts every unique recipient', async (t) => {
  const cfg = {
    ...emptyMail, enabled: true, provider: 'resend', from: 'alerts@example.test',
    to: ' First@example.test, second@example.test；FIRST@example.test; third@example.test， ',
  }
  const addresses = ['First@example.test', 'second@example.test', 'third@example.test']
  const calls = []
  const mon = new Monitor(':memory:', {})
  t.after(() => mon.db.close())
  let rejectSecond = true
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body)
    assert.equal(body.to.length, 1)
    assert.equal(body.subject, 'QuotaDesk 测试邮件')
    calls.push({ to: body.to[0], id: options.headers['Idempotency-Key'] })
    return { ok: !rejectSecond || body.to[0] !== addresses[1], status: 422 }
  })
  assert.equal(mailConfig(cfg).to, addresses.join(', '))
  const send = (config) => mon.configure({ config, secret: 'fixture' }, true)
  await assert.rejects(send({ ...cfg, to: cfg.to + 'broken' }), /broken/)
  await assert.rejects(send({ ...cfg, to: ' ; ，' }), /至少/)
  await assert.rejects(send({ ...cfg, from: cfg.to }), /发件邮箱/)
  assert.equal(calls.length, 0)
  await assert.rejects(send(cfg), /2\/3.*second@example.test/)
  assert.deepEqual(calls.map((m) => m.to), addresses)
  assert.equal(new Set(calls.map((m) => m.id)).size, 3)
  rejectSecond = false
  assert.equal(await send(cfg), 3)
  assert.equal(mon.state.mail.enabled, false)
})

test('each low-balance alert retains individual delivery results and retry keys across restarts', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'quotadesk-recipients-'))
  const database = join(folder, 'wallet.sqlite')
  const calls = []
  let fail = true
  function open() {
    const mon = new Monitor(database, {}, undefined, async (_config, _secret, msg) => {
      calls.push(msg)
      if (fail && msg.to === 'b@example.test') throw Error('rejected')
    })
    t.mock.method(mon, 'dispatch', () => {})
    return mon
  }
  let mon = open()
  t.after(async () => {
    mon.db.close()
    await rm(folder, { recursive: true, force: true })
  })
  const cfg = { ...emptyMail, enabled: true, host: 'localhost', from: 'alerts@example.test',
    to: 'a@example.test；b@example.test, c@example.test;a@example.test' }
  await mon.configure({ config: cfg })
  mon.change((s) => {
    const site = { id: 'site', name: '站点', threshold: 2, history: [], logs: [] }
    s.sites.push(site)
    mon.apply(s, site, { unit: 'CNY', balance: 1 }, Date.now())
  })
  await mon.drain()
  const [alert] = mon.state.notices
  assert.equal(alert.delivery, 'failed')
  assert.deepEqual(alert.recipients.map((r) => r.delivery), ['sent', 'failed', 'sent'])
  assert.deepEqual(calls.map((m) => m.to), ['a@example.test', 'b@example.test', 'c@example.test'])
  assert.equal(new Set(calls.map((m) => m.id)).size, 3)
  mon.db.close()
  mon = open()
  await mon.drain()
  assert.equal(calls.length, 3)
  fail = false
  mon.retry(alert.id)
  await mon.drain()
  assert.equal(calls.length, 4)
  assert.deepEqual(calls[3], calls[1])
  assert.equal(mon.state.notices[0].delivery, 'sent')
  // Change recipients mid-incident, then start a fresh low-balance cycle.
  mon.change((s) => { s.sites[0].paused = true })
  await mon.configure({ config: { ...cfg, to: 'a@example.test;d@example.test' } })
  mon.change((s) => { s.sites[0].paused = false })
  await mon.drain()
  assert.deepEqual(calls.slice(4).map((m) => m.to), ['d@example.test'])
  mon.change((s) => {
    mon.apply(s, s.sites[0], { unit: 'CNY', balance: 5 }, Date.now())
    mon.apply(s, s.sites[0], { unit: 'CNY', balance: 1 }, Date.now())
  })
  await mon.drain()
  assert.equal(mon.state.notices.length, 2)
  assert.deepEqual(calls.slice(5).map((m) => m.to), ['a@example.test', 'd@example.test'])
})

test('startup isolates interrupted recipients and preserves the original single-address retry ID', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'quotadesk-mail-recovery-'))
  const database = join(folder, 'wallet.sqlite')
  const addresses = ['a@example.test', 'b@example.test', 'c@example.test']
  let mon = new Monitor(database, {})
  t.after(async () => {
    mon.db.close()
    await rm(folder, { recursive: true, force: true })
  })
  mon.change((s) => {
    s.mail = { ...emptyMail, enabled: true, to: addresses.join(', ') }
    s.sites.push({ id: 'fixture', paused: false })
    const base = { siteId: 'fixture', site: '本地测试', at: 1, balance: 1, threshold: 2, unit: 'CNY',
      delivery: 'sending', attempts: 1, retryAt: 0 }
    s.notices.push({ ...base, id: 'original-id', destination: addresses[1] })
    const states = ['sent', 'sending', 'pending']
    s.notices.push({ ...base, id: 'new-id', destination: s.mail.to, recipients: addresses.map((address, i) => ({
      id: 'delivery-' + i, address, selected: true, delivery: states[i], attempts: 1, retryAt: 0,
    })) })
  })
  mon.db.close()
  const calls = []
  mon = new Monitor(database, {}, undefined, async (_cfg, _secret, msg) => { calls.push(msg) })
  await mon.drain()
  assert.deepEqual(calls.map((m) => m.to), [addresses[2]])
  const [legacy, group] = mon.state.notices
  assert.equal(legacy.recipients[0].id, legacy.id)
  assert.equal(legacy.delivery, 'uncertain')
  assert.deepEqual(group.recipients.map((r) => r.delivery), ['sent', 'uncertain', 'sent'])
})

test('Flashduty escalates an emailed notice only on a later scheduled low reading and retries the same event', async (t) => {
  const crypto = { encryptStringAsync: async (v) => Buffer.from(v), decryptStringAsync: async (v) => ({ result: v.toString() }) }
  const dir = await mkdtemp(join(tmpdir(), 'quotadesk-flashduty-'))
  const db = join(dir, 'state.sqlite')
  let failMail = true, failQuery = false, now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let mailCount = 0
  const sendMail = async () => {
    mailCount++
    if (failMail) throw Error('mail rejected')
  }
  let mon = new Monitor(db, crypto, undefined, sendMail)
  t.after(async () => { mon.db.close(); await rm(dir, { recursive: true, force: true }) })
  const address = 'https://api.flashcat.cloud/event/push/alert/standard?integration_key=fixture-key'
  let balance = 100, fail = false
  const events = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.toString() !== address) return failQuery ? new Response('', { status: 503 }) : Response.json({ balance })
    assert.equal(options.method, 'POST')
    assert.equal(options.redirect, 'error')
    events.push(JSON.parse(options.body))
    return Response.json({ err: fail ? 'invalid' : '' })
  })
  const idle = async () => {
    for (let i = 0; i < 100 && (mon.sendingFlashduty || mon.sending); i++) await new Promise((resolve) => setTimeout(resolve, 1))
    assert.equal(mon.sendingFlashduty, false)
    assert.equal(mon.sending, false)
  }
  const cycle = async () => {
    now += mon.state.minutes * 60000
    await mon.sweep()
    await idle()
  }
  const { ticket } = await mon.probe({ provider: 'custom', origin: 'https://fixture.test/balance', token: 'private-site-token',
    custom: { balancePath: 'balance', auth: 'bearer', currency: 'CNY' } })
  const id = mon.saveSite({ ticket, name: '测试站点', threshold: 30 })
  await assert.rejects(mon.configureFlashduty({ enabled: true, address: 'https://other.example/?integration_key=secret' }), /集成地址/)
  await mon.configureFlashduty({ enabled: false, address }, true)
  assert.equal(mon.state.flashduty.configured, false)
  await mon.configureFlashduty({ enabled: true, address })
  assert.equal(JSON.stringify(mon.state).includes('fixture-key'), false)
  assert.equal(events.length, 1)
  assert.equal(events[0].labels.kind, 'test')
  fail = true
  balance = 15
  await mon.poll(id); await idle()
  const notice = () => mon.state.notices[0]
  assert.equal(notice().delivery, 'off')
  await cycle()
  assert.equal(events.length, 1)
  // A pending event from the previous parallel-delivery rule must not escape on restart.
  mon.change((s) => { s.notices[0].flashduty = { status: 'pending', attempts: 0 } })
  mon.db.close()
  mon = new Monitor(db, crypto, undefined, sendMail)
  await cycle()
  assert.equal(events.length, 1)
  await mon.configure({ config: { ...emptyMail, enabled: true, host: 'localhost', from: 'me@example.test', to: 'me@example.test' } })
  await idle()
  assert.equal(notice().delivery, 'failed')
  await cycle()
  assert.equal(events.length, 1)
  failMail = false
  await cycle()
  assert.equal(notice().delivery, 'sent')
  assert.equal(events.length, 1)
  await mon.refreshSite(id); await idle()
  mon.preferences({ globalThreshold: 31 })
  await mon.configureFlashduty({ enabled: true })
  await idle()
  assert.equal(events.length, 1)
  failQuery = true
  await cycle()
  assert.equal(events.length, 1)
  failQuery = false
  balance = 12
  await cycle()
  assert.equal(notice().flashduty.status, 'failed')
  assert.equal(events[1].event_status, 'Warning')
  assert.match(events[1].title_rule, /测试站点.*12.*31/)
  assert.ok(!JSON.stringify(events).includes('private-site-token'))
  mon.db.close()
  mon = new Monitor(db, crypto, undefined, sendMail)
  fail = false
  mon.retryFlashduty(notice().id); await idle()
  assert.equal(notice().flashduty.status, 'sent')
  assert.equal(events[1].alert_key, events[2].alert_key)
  await cycle()
  assert.equal(events.length, 3)
  balance = 60
  await mon.poll(id)
  balance = 10
  await mon.poll(id); await idle()
  assert.equal(events.length, 3)
  balance = 31
  await cycle()
  assert.ok(notice().closed)
  assert.equal(events.length, 3)
  balance = 9
  const beforeMail = mailCount
  await cycle()
  assert.equal(mailCount, beforeMail + 1)
  assert.equal(events.length, 3)
  await cycle()
  assert.equal(events.length, 4)
  assert.notEqual(events[3].alert_key, events[2].alert_key)
  await mon.configureFlashduty({ enabled: false })
  balance = 55
  await mon.poll(id)
  balance = 9
  await mon.poll(id)
  assert.equal(events.length, 4)
})
