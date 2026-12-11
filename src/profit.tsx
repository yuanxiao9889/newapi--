import { useState, type FormEvent } from 'react'
import { CalendarDays, Database, KeyRound, RefreshCw, TrendingUp } from 'lucide-react'
import { cashPaidText, dayKey, fullTime, money, netCostText, time, type ProfitBook, type ProfitDay } from './model'
import { api, message } from './native'
import { Surface } from './visuals'

const rmb = (value: number | null) => value == null ? '—' : money(value, 'CNY')

function WalletDetails({ row }: { row: ProfitDay }) {
  const [edit, setEdit] = useState<{ key: string; name: string; unit: string; previous: number; previousPaid: number } | null>(null)
  const [paid, setPaid] = useState('')
  const [amount, setAmount] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  if (!row.wallets?.length) return null
  const totals = row.wallets.reduce((sum, w) => {
    if (w.rate != null && w.opening != null && w.balance != null) {
      sum.opening += w.opening * (w.openingRate ?? w.rate)
      sum.closing += w.balance * w.rate
      sum.adjustment += (w.resumeAdjustment ?? 0) * w.rate
    }
    return sum
  }, { opening: 0, closing: 0, adjustment: 0 })
  async function save(e: FormEvent) {
    e.preventDefault()
    if (!edit || busy) return
    setBusy(true)
    try {
      await api.setWalletTopUp({ day: row.day, key: edit.key, amount: Number(amount), previous: edit.previous,
        paid: Number(paid), previousPaid: edit.previousPaid })
      setEdit(null)
    } catch (e) { setError(message(e)) } finally { setBusy(false) }
  }
  return <><details><summary>钱包明细与充值</summary>
    <p>已观测钱包按成本折算：基准 {rmb(totals.opening)} · 最后余额 {rmb(totals.closing)}
      {totals.adjustment !== 0 && <> · 停用期间余额调整 {rmb(totals.adjustment)}</>}</p>
    <table><thead><tr>{['钱包', '基准余额', '最后余额', '余额回升', '充值到账', '充值实付', '净成本', ''].map(h => <th key={h}>{h}</th>)}</tr></thead>
      <tbody>{row.wallets.map(w => <tr key={w.key}><td>{w.name}</td>
        <td title={w.since ? fullTime(w.since) : undefined}>{w.opening == null ? '—' : money(w.opening, w.faceUnit ?? w.unit)}</td>
        <td title={w.at ? fullTime(w.at) : undefined}>{w.balance == null ? '—' : money(w.balance, w.faceUnit ?? w.unit)}</td>
        <td>{w.opening == null ? '—' : money(w.increases, w.faceUnit ?? w.unit)}</td><td>{money(w.topUp, w.faceUnit ?? w.unit)}</td>
        <td>{w.estimatedCash ? '约 ' : ''}{rmb(w.cashPaid)}</td><td>{rmb(w.value)}{w.awaitingBalance && w.value != null && '（充值前）'}</td><td><button className="text-action" disabled={w.opening == null} onClick={() => {
          const previousPaid = w.cashPaid
          setEdit({ key: w.key, name: w.name, unit: w.faceUnit ?? w.unit, previous: w.topUp, previousPaid })
          setPaid(String(Number(previousPaid.toFixed(8)))); setAmount(String(w.topUp)); setError('')
        }}>登记充值</button></td></tr>)}</tbody></table>
    <p className="note">余额回升含退款和充值，显示相邻两次查询间可观察到的净增加额。</p>
  </details>{edit && <Surface name="登记钱包充值" open close={() => { if (!busy) setEdit(null) }}>
    <form onSubmit={save}><div className="form-body"><p>{row.day} · {edit.name}</p>
      <label className="field">基准后累计充值到账额（{edit.unit}）
        <input type="number" min="0" step="any" required autoFocus value={amount} onChange={e => setAmount(e.target.value)} />
        <small>多笔充值填合计，包含赠送额。例如充 100 送 15，到账金额填 115。</small></label>
      <label className="field">累计实付金额（人民币）
        <input type="number" min="0" step="any" required value={paid} onChange={e => setPaid(e.target.value)} /></label>
      {error && <p role="alert">{error}</p>}</div>
      <footer className="overlay-foot"><button className="btn secondary" type="button" disabled={busy} onClick={() => setEdit(null)}>取消</button>
        <button className="btn primary" disabled={busy}>保存并重算</button></footer></form>
  </Surface>}</>
}

function totals(rows: ProfitDay[]) {
  const ready = rows.filter(r => r.profit !== null)
  const pending = rows.length - ready.length
  const provisional = ready.filter(r => r.provisional).length
  return {
    revenue: ready.length ? ready.reduce((sum, r) => sum + r.revenue!, 0) : null,
    cost: ready.length ? ready.reduce((sum, r) => sum + r.cost, 0) : null,
    profit: ready.length ? ready.reduce((sum, r) => sum + r.profit!, 0) : null,
    note: [ready.length + ' 天已计入', pending ? pending + ' 天待核算' : '',
      ready.some(r => r.balanceSince != null && r.balanceSince > new Date(r.day + 'T00:00:00').getTime()) ? '含日内基准后的利润' : '',
      provisional ? '含 ' + provisional + ' 天暂估利润' : ready.some(r => r.estimated) ? '含估算' : ''].filter(Boolean).join(' · '),
  }
}

function SourceForm({ book, close }: { book: ProfitBook | null; close: () => void }) {
  const [origin, setOrigin] = useState(book?.origin ?? '')
  const [userId, setUserId] = useState(book?.userId ?? '')
  const [token, setToken] = useState('')
  const [rate, setRate] = useState(book?.rate?.toString() ?? '')
  const latestStart = book?.start ?? dayKey(new Date())
  const [start, setStart] = useState(latestStart)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await api.saveProfitSource({ origin, userId, token, rate: rate.trim() ? Number(rate) : null, start })
      close()
    } catch (e) { setError(message(e)) } finally { setBusy(false) }
  }
  return <Surface name={book ? '收入站设置' : '接入全站用量'} open close={() => { if (!busy) close() }}>
    <form onSubmit={submit}>
      <div className="form-body">
        <label className="field">New API 收入站地址
          <input autoFocus={!book} required readOnly={!!book} value={origin} onChange={e => setOrigin(e.target.value)} placeholder="https://api.example.com" />
        </label>
        <label className="field">管理员访问令牌
          <input type="password" autoComplete="off" autoFocus={!!book} required={!book} value={token} onChange={e => setToken(e.target.value)}
            placeholder={book ? '留空沿用已保存的令牌' : '在收入站创建访问令牌'} />
        </label>
        <p className="note">创建令牌时勾选「管理 → 日志 → 查看」，即可读取所有用户的消费汇总。</p>
        <label className="field">管理员用户 ID
          <input inputMode="numeric" pattern="[1-9][0-9]*" value={userId} onChange={e => setUserId(e.target.value)} placeholder="站点要求时填写数字 ID" />
        </label>
        <label className="field">收入折算比例（元 / 站点显示单位）
          <input type="number" step="any" min="0" value={rate} onChange={e => setRate(e.target.value)} placeholder="留空使用收入站公布的汇率" />
        </label>
        <label className="field">利润起算日期
          <input type="date" required min="1970-01-01" max={latestStart} value={start} onChange={e => setStart(e.target.value)} />
        </label>
        {start < latestStart && <p className="note">可补查总账用量。余额核算需要当时的钱包读数，缺少基准的日期会标为待核对。</p>}
        {error && <p className="feedback error" role="alert">{error}</p>}
      </div>
      <footer className="overlay-foot">
        <button type="button" className="btn secondary" disabled={busy} onClick={close}>取消</button>
        <button className="btn primary" disabled={busy}>{busy ? '正在读取全站用量…' : '验证并保存'}</button>
      </footer>
    </form>
  </Surface>
}

export function ProfitPage({ book, inform }: { book: ProfitBook | null; inform: (message: string) => void }) {
  const [editing, setEditing] = useState(false), [monthly, setMonthly] = useState(false)
  const [loading, setLoading] = useState(false)
  async function refresh() {
    if (loading) return
    setLoading(true)
    try {
      await api.refresh({ income: true })
      inform('全站收入已刷新，利润已按最新钱包记录重算')
    } catch (error) { inform(message(error)) }
    finally { setLoading(false) }
  }
  const today = dayKey(new Date()), days = book?.days ?? []
  const current = days.find(r => r.day === today)
  const months = new Map<string, ProfitDay[]>()
  for (const row of days) {
    const month = row.day.slice(0, 7)
    if (!months.has(month)) months.set(month, [])
    months.get(month)!.push(row)
  }
  const thisMonth = totals(months.get(today.slice(0, 7)) ?? []), all = totals(days)
  const dailyNote = (r: ProfitDay) => [
    r.provisional ? '暂估利润，按已知成本计算' : '',
    r.balanceSince != null ? (r.unobserved ? '缺少当日余额记录' : '余额基准 ' + time(r.balanceSince) + ' 起') : '历史用量口径',
    r.provisional && r.subCoverageGaps.length ? '缺少 00:00 至各 SUB 钱包首次记录时的扣费' : '',
    r.revenue == null ? '待补全站收入' : '',
    r.missing.length ? (r.provisional ? '已跳过缺失成本：' : '待补成本：') + [...new Set(r.missing)].join('、') : '',
    r.partialLocal ? '账户全天成本待核对' : r.estimated && r.balanceSince == null ? '含估算成本' : '',
    r.reportedFallback ? '含平台日统计' : '',
    r.archivedEstimate ? '含旧版日累计，零点时间未留存' : '',
  ].filter(Boolean).join(' · ') || (r.day === today ? '截至最近查询' : '已汇总')
  const rows = monthly ? [...months].map(([day, entries]) => ({ day, ...totals(entries), subCoverageGaps: [] })) :
    days.map(r => ({ ...r, note: dailyNote(r) }))
  return <>
    {!book ? <section className="panel first-run">
      <div className="welcome-mark"><TrendingUp size={30} /></div>
      <h2>接入你的 New API 收入站</h2>
      <p>使用管理员访问令牌读取全站消费，可选择从哪一天开始统计利润。</p>
      <button className="btn primary" onClick={() => setEditing(true)}><KeyRound size={16} />录入超管收入站</button>
    </section> : <div className="profit-page">
      <div className="profit-stats">
        {[
          { label: current?.provisional ? '今日利润（暂估）' : '今日利润', value: current?.profit ?? null, note: current ? dailyNote(current) : '等待今日用量', icon: TrendingUp },
          { label: '本月利润', value: thisMonth.profit, note: thisMonth.note, icon: CalendarDays },
          { label: '累计利润', value: all.profit, note: all.note, icon: Database },
        ].map(({ label, value, note, icon: Icon }, i) => <section className={'stat' + (i === 0 ? ' hero-stat' : '')} key={label}>
          <span className="stat-label"><Icon size={15} />{label}</span><strong>{rmb(value)}</strong><span className="stat-foot" title={note}>{note}</span>
        </section>)}
      </div>
      <section className="panel profit-source">
        <div><h2>收入站</h2><b>{book.origin}</b>
          <p className="note">从 {book.start} 开始记录 · 上次读取全站用量 {fullTime(book.checked)}</p>
          <p className="note">利润 = 同期总账用量 − 上游净成本。充值实付记录现金支出，钱包净消耗按期初余额与当天充值的加权平均成本折算。退款回到钱包后抵扣消耗。</p></div>
        <div className="heading-actions">
          <button className="btn secondary" onClick={() => setEditing(true)}>收入站设置</button>
          <button className="btn secondary" disabled={loading} onClick={refresh}><RefreshCw size={14} className={loading ? 'spin' : ''} />{loading ? '正在读取收入…' : '刷新收入'}</button>
        </div>
        {book.error && <p className="feedback error" role="alert">{book.error} 当前保留上次成功读取的数据。</p>}
      </section>
      <section className="panel table-panel">
        <div className="table-tools"><h2>利润明细</h2><div className="heading-actions">
          {[false, true].map(m => <button className={'btn ' + (monthly === m ? 'primary' : 'secondary')} key={String(m)} aria-pressed={monthly === m} onClick={() => setMonthly(m)}>{m ? '按月' : '按日'}</button>)}
        </div></div>
        <div className="table-scroll"><table><thead><tr>
          <th>{monthly ? '月份' : '日期'}</th><th className="num">总账用量</th>{!monthly && <th className="num">充值实付</th>}<th className="num">上游净成本</th><th className="num">利润</th><th>统计状态</th>
        </tr></thead><tbody>{rows.map(r => <tr key={r.day}><td>{r.day}</td><td className="num">{rmb(r.revenue)}</td>
          {!monthly && <td className="num">{'missing' in r ? cashPaidText(r) : '—'}</td>}
          <td className="num">{'missing' in r ? netCostText(r) : rmb(r.cost)}</td><td className="num balance">{rmb(r.profit)}</td><td className="profit-note">{r.note}
            {'wallets' in r && <WalletDetails row={r} />}
            {r.subCoverageGaps.length > 0 && <details><summary>查看缺失时段（至 {time(r.subCoverageGaps.at(-1)!.since)}）</summary>
              {r.subCoverageGaps.map(gap => <div key={gap.name + gap.since}>{gap.name} · 00:00–{time(gap.since)}</div>)}
            </details>}</td></tr>)}</tbody></table></div>
      </section>
    </div>}
    {editing && <SourceForm book={book} close={() => setEditing(false)} />}
  </>
}
