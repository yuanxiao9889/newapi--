import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, scryptSync } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Monitor, displayState } from '../desktop/monitor.mjs'
import { exportConfig, importConfig, readConfigFile, writeConfigFile } from '../desktop/config-transfer.mjs'
import { emptyMail } from '../desktop/mail.mjs'

const password = 'fixture-passphrase'
function machine(t, name) {
  const prefix = name + ':'
  const monitor = new Monitor(':memory:', {
    encryptStringAsync: async (s) => Buffer.from(prefix + s),
    decryptStringAsync: async (b) => {
      assert.ok(b.toString().startsWith(prefix))
      return { result: b.toString().slice(prefix.length) }
    },
  })
  t.after(() => monitor.db.close())
  return monitor
}
function setupFetch(t) {
  t.mock.method(globalThis, 'fetch', async (input, { headers }) => {
    const path = new URL(input).pathname
    if (path.endsWith('/v1/usage')) {
      assert.equal(headers.Authorization, 'Bearer fixture-sub-key')
      return Response.json({ mode: 'unrestricted', balance: 35, daily_usage: [] })
    }
    const data = path.endsWith('/api/status') ? { quota_display_type: 'USD', quota_per_unit: 100, enable_data_export: false }
      : path.endsWith('/api/user/self') ? { id: 42, quota: 5000 } : { quota: 0 }
    return Response.json({ success: true, data })
  })
}
async function add(monitor, provider, name, token) {
  const input = { provider, origin: 'https://fixture.test', token, userId: '42', walletGroup: '分组一' }
  const { ticket } = await monitor.probe(input)
  return monitor.saveSite({ ticket, name, threshold: 7, walletGroup: '分组一', autoUsd: true, fallbackRate: 6 })
}

test('portable encrypted configs merge by account/key, re-encrypt local secrets and resume polling', async (t) => {
  setupFetch(t)
  const src = machine(t, 'source'), dest = machine(t, 'target')
  const first = await add(src, 'new-api', '暂停的站点', 'fixture-new-token')
  await src.updateSite({ id: first, paused: true })
  await add(src, 'sub2api', '共享钱包', 'fixture-sub-key')
  src.preferences({ theme: 'dark', minutes: 30, globalThreshold: 2, followSystemProxy: false })
  await src.configure({ config: { ...emptyMail, provider: 'resend', from: 'from@example.test', to: 'one@example.test' },
    secret: 'fixture-mail-secret' })
  const fdAddress = 'https://api.flashcat.cloud/event/push/alert/standard?integration_key=fixture-transfer'
  await src.configureFlashduty({ enabled: false, address: fdAddress })
  const { bytes, count } = await exportConfig(src, password)
  assert.equal(count, 2)
  for (const value of ['fixture-new-token', 'fixture-mail-secret', 'fixture-sub-key', 'fixture-transfer', 'fixture.test', 'example.test'])
    assert.ok(!bytes.includes(Buffer.from(value)))
  assert.notDeepEqual(bytes, (await exportConfig(src, password)).bytes)
  const dir = await mkdtemp(join(tmpdir(), 'quotadesk-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'config.qdconfig')
  await writeConfigFile(file, bytes)
  await writeConfigFile(file, bytes)
  assert.deepEqual(await readdir(dir), ['config.qdconfig'])
  assert.deepEqual(await importConfig(dest, await readConfigFile(file), password, true), { added: 2, skipped: 0 })
  const [newApi, sub] = dest.state.sites
  assert.equal(dest.state.followSystemProxy, false)
  assert.equal(await dest.secret('flashduty'), fdAddress)
  assert.deepEqual(dest.state.flashduty, { enabled: false, configured: true })
  assert.deepEqual([newApi.paused, newApi.userId, newApi.threshold, newApi.autoUsd, sub.walletGroup],
    [true, '42', 7, true, '分组一'])
  assert.deepEqual([dest.state.theme, dest.state.minutes, dest.state.globalThreshold, dest.state.mail.to],
    ['dark', 30, 2, 'one@example.test'])
  assert.equal(await dest.secret(newApi.id), 'fixture-new-token')
  assert.equal(await dest.secret(sub.id), 'fixture-sub-key')
  assert.equal(await dest.secret('mail'), 'fixture-mail-secret')
  assert.ok(!JSON.stringify(displayState(dest.state)).includes('fixture-new-token'))
  await dest.sweep()
  assert.deepEqual(dest.state.sites.map((s) => s.health), ['ok', 'ok'])
  assert.equal(displayState(dest.state).sites[1].accountBalance, 210)
  dest.preferences({ theme: 'light', followSystemProxy: true })
  dest.change((s) => { s.sites[0].name = '保留本机备注' })
  assert.deepEqual(await importConfig(dest, bytes, password, false), { added: 0, skipped: 2 })
  assert.deepEqual([dest.state.theme, dest.state.sites[0].name], ['light', '保留本机备注'])
  assert.equal(dest.state.followSystemProxy, true)
})

test('incorrect passwords, corrupt files and partial database writes leave the destination intact', async (t) => {
  setupFetch(t)
  const src = machine(t, 'source'), dest = machine(t, 'target')
  await add(src, 'new-api', '样例', 'fixture-new-token')
  await add(src, 'sub2api', '样例二', 'fixture-sub-key')
  await dest.configure({ config: emptyMail, secret: 'local-original' })
  const original = structuredClone(dest.state)
  const { bytes } = await exportConfig(src, password)
  const corrupt = Buffer.from(bytes)
  corrupt[corrupt.length - 1] ^= 1
  await assert.rejects(importConfig(dest, bytes, 'wrong-password', true), /密码/)
  await assert.rejects(importConfig(dest, corrupt, password, true), /完整/)
  await assert.rejects(importConfig(dest, Buffer.from('bad'), password, true), /文件/)
  const write = dest.putSecret.bind(dest)
  let writes = 0
  t.mock.method(dest, 'putSecret', (id, cipher) => {
    if (++writes === 2) throw Error('fixture write failure')
    write(id, cipher)
  })
  await assert.rejects(importConfig(dest, bytes, password, true), /write failure/)
  assert.deepEqual(dest.state, original)
  assert.equal(await dest.secret('mail'), 'local-original')
  assert.equal(dest.db.prepare('SELECT COUNT(*) AS n FROM secrets').get().n, 1)
})

test('a complete backup restores monitoring history, both notification channels and the original delivery keys', async (t) => {
  setupFetch(t)
  const src = machine(t, 'source'), dest = machine(t, 'target')
  t.mock.method(src, 'dispatch', () => {})
  const id = await add(src, 'sub2api', '历史记录样例', 'fixture-sub-key')
  const address = 'https://api.flashcat.cloud/event/push/alert/standard?integration_key=fixture-restore'
  await src.configureFlashduty({ enabled: true, address })
  await src.configure({ config: { ...emptyMail, enabled: true, provider: 'resend',
    from: 'from@example.test', to: 'first@example.test, second@example.test' }, secret: 'mail-key' })
  src.preferences({ globalThreshold: 500 })
  src.change(s => {
    const site = s.sites[0]
    site.history = [{ day: '2026-09-01', value: 8 }]
    site.walletSpend.history = [{ day: '2026-09-02', value: 11, at: 1234, since: 1000 }]
    site.logs.unshift({ at: 2345, text: '历史查询记录' })
    const open = s.notices[0]
    open.delivery = 'sending'
    open.recipients[0].delivery = 'sent'
    open.recipients[1].delivery = 'sending'
    s.notices.push({ ...structuredClone(open), id: 'previous-alert', at: 100, closed: 200,
      delivery: 'sent', recipients: open.recipients.map(r => ({ ...r, delivery: 'sent' })),
      flashduty: { status: 'sent', confirmedAt: 150, attempts: 1, balance: 24, threshold: 50 } })
  })
  const { bytes, count, profitDays, noticeCount } = await exportConfig(src, password)
  assert.deepEqual([count, profitDays, noticeCount], [1, 0, 2])
  for (const value of ['mail-key', 'fixture-restore', '历史查询记录', 'previous-alert'])
    assert.ok(!bytes.includes(Buffer.from(value)))
  await importConfig(dest, bytes, password, true)
  for (const [key, value] of Object.entries(JSON.parse(JSON.stringify(src.state.sites[0]))))
    assert.deepEqual(dest.state.sites[0][key], value, key)
  assert.deepEqual(dest.state.mail, src.state.mail)
  assert.deepEqual(dest.state.flashduty, src.state.flashduty)
  assert.equal(await dest.secret('mail'), 'mail-key')
  assert.equal(await dest.secret('flashduty'), address)
  assert.equal(await dest.secret(id), 'fixture-sub-key')
  const [open, closed] = dest.state.notices
  assert.equal(open.id, src.state.notices[0].id)
  assert.equal(open.siteId, id)
  assert.equal(open.delivery, 'uncertain')
  assert.deepEqual(open.recipients.map(r => r.id), src.state.notices[0].recipients.map(r => r.id))
  assert.deepEqual(open.recipients.map(r => r.delivery), ['sent', 'uncertain'])
  assert.deepEqual(closed, src.state.notices[1])
  await importConfig(dest, bytes, password, true)
  assert.equal(dest.state.notices.length, 2)
})

test('a configured notification credential cannot silently disappear from a backup', async t => {
  const src = machine(t, 'source')
  src.change(s => { s.flashduty.configured = true })
  await assert.rejects(exportConfig(src, password), /Flashduty/)
  src.change(s => {
    s.flashduty.configured = false
    s.mail = { ...emptyMail, enabled: true, provider: 'resend', from: 'from@example.test', to: 'to@example.test' }
  })
  await assert.rejects(exportConfig(src, password), /邮件服务凭据/)
})

test('v1 settings-only files still restore the original snapshot and saved mail', async (t) => {
  const dest = machine(t, 'target')
  const header = Buffer.from('QuotaDesk config v1\n'), salt = Buffer.alloc(16, 1), nonce = Buffer.alloc(12, 2)
  const key = scryptSync(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(header)
  const prefs = { theme: 'dark', minutes: 30, globalThreshold: null, mail: emptyMail, mailSecret: 'v1-mail' }
  const site = { name: '旧站点', provider: 'new-api', origin: 'https://fixture.test', userId: '42',
    accountId: 42, unit: 'CNY', checked: 100, balance: 8, threshold: 5, paused: true }
  const body = Buffer.concat([cipher.update(JSON.stringify({ ...prefs, entries: [{ site, token: 'v1-token' }] })), cipher.final()])
  const bytes = Buffer.concat([header, salt, nonce, cipher.getAuthTag(), body])
  await assert.rejects(importConfig(dest, bytes, password, true, 'restore'), /旧版.*合并导入/)
  assert.deepEqual(await importConfig(dest, bytes, password, true), { added: 1, skipped: 0 })
  const restored = dest.state.sites[0]
  assert.equal(restored.balance, 8)
  assert.equal(restored.health, 'pending')
  assert.deepEqual(restored.history, [])
  assert.equal(await dest.secret(restored.id), 'v1-token')
  assert.equal(await dest.secret('mail'), 'v1-mail')
})

test('full restore replaces a populated workspace and its secrets atomically, including an empty backup', async t => {
  setupFetch(t)
  const now = new Date(2026, 10, 27, 10).getTime(), day = '2026-11-27'
  t.mock.method(Date, 'now', () => now)
  const src = machine(t, 'backup'), dest = machine(t, 'local')
  const blank = (await exportConfig(src, password)).bytes
  const restoredId = await add(src, 'new-api', '备份站点', 'backup-token')
  const localId = await add(dest, 'new-api', '同一账户的旧配置', 'local-token')
  const extra = await add(dest, 'sub2api', '本机独有', 'fixture-sub-key')
  await dest.configure({ config: emptyMail, secret: 'old-mail' })
  src.preferences({ theme: 'dark', minutes: 30, followSystemProxy: false })
  for (const [m, origin, revenue] of [[src, 'https://backup.test', 115], [dest, 'https://local.test', 99]]) {
    m.change(s => {
      s.profit = { origin, userId: '1', revision: 1, checked: now, start: day, lastDay: day,
        days: { [day]: { revenue, closed: false, costs: {}, minutes: 15 } } }
      s.notices.push({ id: 'same-notice-id', site: s.sites[0].name, siteId: s.sites[0].id, at: now,
        closed: now, balance: 5, threshold: 10, unit: 'CNY' })
    })
    m.putSecret('profit-source', await m.crypto.encryptStringAsync(origin))
  }
  const { bytes } = await exportConfig(src, password)
  const original = structuredClone(dest.state)
  const { ticket } = await dest.probe({ provider: 'new-api', origin: 'https://fixture.test', token: 'stale-token' })
  const oldSecrets = () => dest.db.prepare('SELECT * FROM secrets ORDER BY id').all()
  const oldCredentials = oldSecrets()
  const write = dest.putSecret.bind(dest)
  const failure = t.mock.method(dest, 'putSecret', (id, cipher) => {
    if (id === restoredId) throw Error('fixture restore failure')
    write(id, cipher)
  })
  await assert.rejects(importConfig(dest, bytes, password, true, 'restore'), /fixture restore failure/)
  assert.deepEqual(dest.state, original)
  assert.deepEqual(oldSecrets(), oldCredentials)
  assert.ok(dest.tickets.has(ticket))
  failure.mock.restore()
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await importConfig(dest, bytes, password, false, 'restore'), { added: 1, skipped: 0 })
    assert.deepEqual(dest.state.sites.map(s => [s.id, s.name]), [[restoredId, '备份站点']])
    assert.deepEqual(dest.state.notices, src.state.notices)
    assert.deepEqual(dest.state.profit, src.state.profit)
    assert.deepEqual([dest.state.theme, dest.state.minutes, dest.state.followSystemProxy], ['dark', 30, false])
    assert.equal(await dest.secret(restoredId), 'backup-token')
    assert.equal(await dest.secret('profit-source'), 'https://backup.test')
    for (const id of [localId, extra, 'mail']) assert.equal(await dest.secret(id), '')
    assert.equal(dest.tickets.size, 0)
  }
  await importConfig(dest, blank, password, true, 'restore')
  assert.deepEqual(dest.state, machine(t, 'empty').state)
  assert.deepEqual(oldSecrets(), [])
})

test('custom balance monitors keep their query, key and alert behavior across configuration transfer', async (t) => {
  const src = machine(t, 'source'), dest = machine(t, 'target')
  const origin = 'https://fixture.test/v1/balance'
  const custom = { auth: 'bearer', balancePath: 'balance', currency: 'CNY', topUpBonusPercent: 15 }
  const input = { provider: 'custom', token: 'fixture-custom-key', origin, custom }
  let amount = '12.50', scope = 'tenant'
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, origin)
    assert.equal(options.headers.Authorization, 'Bearer fixture-custom-key')
    assert.equal(options.redirect, 'manual')
    return Response.json({ object: 'balance', balance: amount, currency: 'CNY', scope })
  })
  const probe = await src.probe(input)
  assert.deepEqual([probe.accountBalance, probe.balanceScope, probe.usage], [12.5, 'tenant', false])
  const id = src.saveSite({ ticket: probe.ticket, threshold: 5, name: 'TokenMei' })
  const duplicate = await src.probe(input)
  assert.throws(() => src.saveSite({ ticket: duplicate.ticket, threshold: 0 }), /已经添加/)
  const { bytes } = await exportConfig(src, password)
  assert.ok(!bytes.includes(Buffer.from(input.token)))
  assert.deepEqual(await importConfig(dest, bytes, password, false), { added: 1, skipped: 0 })
  assert.deepEqual(await importConfig(dest, bytes, password, false), { added: 0, skipped: 1 })
  const importedId = dest.state.sites[0].id
  amount = '-0.45'
  scope = 'sub_account'
  await dest.refreshSite(importedId)
  const view = displayState(dest.state)
  assert.deepEqual(view.sites[0].custom, custom)
  assert.deepEqual(view.wallets, [{ unit: 'CNY', value: -0.45, rmb: -0.45 }])
  assert.equal(view.sites[0].balanceScope, 'sub_account')
  assert.deepEqual([view.sites[0].todayValue, view.sites[0].monthValue, view.sites[0].history], [null, null, []])
  assert.equal(view.notices[0].balance, -0.45)
  for (const invalid of ['', false, null, 'N/A', {}, '1e999']) {
    amount = invalid
    await dest.refreshSite(importedId)
    assert.equal(dest.state.sites[0].health, 'offline')
    assert.equal(dest.state.sites[0].balance, -0.45)
  }
  amount = '0.00'
  await dest.refreshSite(importedId)
  assert.equal(dest.state.sites[0].balance, 0)
  const edited = await src.probe({ ...input, id, token: '' })
  assert.equal(edited.balance, 0)
  await assert.rejects(src.probe({ ...input, id, token: '', origin: origin + '/changed' }), /重新填写/)
  await assert.rejects(src.probe({ ...input, id, token: '', origin: 'https://elsewhere.test' }), /重新填写/)
})

test('custom queries support nested numeric fields, X-API-Key and dollar balances', async (t) => {
  const mon = machine(t, 'source')
  const custom = { auth: 'x-api-key', balancePath: 'data.0.available', currency: 'USD' }
  const input = { provider: 'custom', origin: 'https://fixture.test/prefix/v1/', custom, token: 'fixture-api-key' }
  t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    assert.equal(url, input.origin)
    assert.equal(headers['X-API-Key'], input.token)
    assert.equal(headers.Authorization, undefined)
    return Response.json({ data: [{ available: 2 }] })
  })
  const { ticket } = await mon.probe(input)
  assert.throws(() => mon.saveSite({ ticket, threshold: 0 }), /换算参数/)
  mon.saveSite({ ticket, threshold: 20, fallbackRate: 7 })
  assert.equal(displayState(mon.state).sites[0].accountBalance, 14)
  assert.equal(mon.state.notices[0].unit, 'CNY')
  const dest = machine(t, 'target')
  await importConfig(dest, (await exportConfig(mon, password)).bytes, password, false)
  await dest.sweep()
  assert.deepEqual(displayState(dest.state).wallets, [{ unit: 'CNY', value: 14, rmb: 14 }])
  await assert.rejects(mon.probe({ ...input, custom: { ...custom, balancePath: 'data.missing' } }), /找不到/)
})
