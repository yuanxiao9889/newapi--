// Retirement follows the ledger's local calendar days. The end day is active again.
export function retiredOn(site, day) {
  return site.retirements?.some(({ from, until }) => from <= day && (!until || day < until)) ?? false
}

export function retirementStart(site) {
  const last = site.retirements?.at(-1)
  return last && !last.until ? last.from : null
}
