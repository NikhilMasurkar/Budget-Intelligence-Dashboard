// Budget maths for the AI screen — pure functions, no network.
//
// The rule here: the app does every sum, the AI only explains. Whatever the
// model is told is worked out below, so its figures match the Dashboard's.
import { splitSpendInvest, investmentCategoryIds } from './money'

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const inr = n => (Math.round(n) < 0 ? '-₹' : '₹') + Math.abs(Math.round(n)).toLocaleString('en-IN')
const pct = n => `${Math.round(n)}%`
const amt = row => +row.amount || 0
const sum = rows => rows.reduce((s, row) => s + amt(row), 0)
const biggestFirst = (a, b) => b.total - a.total
const firstName = userName => String(userName || '').trim().split(/\s+/)[0] || 'the user'

function groupBy(rows, keyOf) {
  const groups = new Map()
  rows.forEach(row => {
    const key = keyOf(row)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  })
  return groups
}
// "petrol" and "Petrol " are one item; the first spelling seen is shown.
const byItem = rows => [...groupBy(rows, e => String(e.itemName || 'Unnamed').trim().toLowerCase()).values()]
  .map(list => ({ name: String(list[0].itemName || 'Unnamed').trim(), rows: list, total: sum(list) }))
  .sort(biggestFirst)

export function detectEmployment(income) {
  const sources = income.map(i => (i.source || '').toLowerCase())
  if (sources.some(s => s.includes('salary'))) return 'salaried'
  if (sources.some(s => s.includes('freelance'))) return 'freelancer'
  return 'general'
}

// India new tax regime, FY 2025-26 and 2026-27 (same slabs both years).
// ₹75,000 standard deduction; nothing to pay up to ₹12L taxable (rebate u/s
// 87A); just above that, tax is capped at the part over ₹12L (marginal
// relief); then 4% cess.
const SLABS = [[400000, 0.05], [800000, 0.10], [1200000, 0.15], [1600000, 0.20], [2000000, 0.25], [2400000, 0.30]]
export function calcIncomeTax(annualGross) {
  const taxable = Math.max(0, annualGross - 75000)
  if (taxable <= 1200000) return 0
  const slabTax = SLABS.reduce((tax, [from, rate], i) => {
    const to = SLABS[i + 1]?.[0] ?? Infinity
    return tax + Math.max(0, Math.min(taxable, to) - from) * rate
  }, 0)
  return Math.round(Math.min(slabTax, taxable - 1200000) * 1.04)
}

/**
 * Everything about the chosen period, summed once for the score, the analysis
 * and the chat.
 *
 * Averages use FINISHED months only: half of December next to full months would
 * read as "you spent less". If nothing has finished yet, the running month is
 * all there is. A month counts as finished from its last day.
 */
export function summarise({ expenses, income, categories, selMonths, year, now = new Date() }) {
  const exp = expenses.filter(e => selMonths.includes(+e.month - 1))
  const inc = income.filter(i => selMonths.includes(+i.month - 1))
  const months = [...new Set([...exp, ...inc].map(row => +row.month))].sort((a, b) => a - b)

  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  const unfinished = m => +year > tomorrow.getFullYear()
    || (+year === tomorrow.getFullYear() && m > tomorrow.getMonth())
  const finished = months.filter(m => !unfinished(m))
  const basis = finished.length ? finished : months
  const n = Math.max(basis.length, 1)
  const inBasis = rows => rows.filter(row => basis.includes(+row.month))
  const avg = rows => sum(inBasis(rows)) / n

  const total = splitSpendInvest(exp, categories)
  const typical = splitSpendInvest(inBasis(exp), categories)
  const { investIds } = total

  const lastMonth = basis[basis.length - 1]
  const cats = [...groupBy(exp.filter(e => !investIds.has(e.categoryId)), e => e.categoryId)]
    .map(([id, rows]) => {
      const cat = categories.find(c => c.id === id)
      const last = sum(rows.filter(e => +e.month === lastMonth))
      return {
        name: cat?.name || 'Uncategorized',
        budget: +cat?.budget || 0,
        total: sum(rows),
        avg: avg(rows),
        last,
        before: n > 1 ? (avg(rows) * n - last) / (n - 1) : null, // typical month before the latest one
        items: byItem(rows).map(item => ({ name: item.name, total: item.total, avg: avg(item.rows) })),
      }
    })
    .sort(biggestFirst)

  const incomeAvg = avg(inc), spendAvg = typical.spend / n
  return {
    months, basis, lastMonth, cats,
    unfinished: months.filter(m => !basis.includes(m)),
    sources: [...groupBy(inc, i => i.source || 'Other')]
      .map(([name, rows]) => ({ name, total: sum(rows), avg: avg(rows) })).sort(biggestFirst),
    totals: { income: sum(inc), spend: total.spend, invest: total.invest },
    avg: { income: incomeAvg, spend: spendAvg, invest: typical.invest / n, kept: incomeAvg - spendAvg },
    keptPct: incomeAvg > 0 ? (incomeAvg - spendAvg) / incomeAvg * 100 : null,
    employment: detectEmployment(income),
  }
}

// ── Score — worked out here, so the same data always gives the same score ────
function scoreOf(s) {
  const top = [...s.cats].sort((a, b) => b.avg - a.avg)[0]
  const topPct = top && s.avg.income > 0 ? top.avg / s.avg.income * 100 : 0

  let score = 5
  if (s.avg.kept < 0)         score -= 3
  else if (s.keptPct >= 20)   score += 2
  else if (s.keptPct >= 10)   score += 1
  if (s.totals.invest > 0)    score += 1
  if (topPct > 50)            score -= 1

  let summary
  if (s.totals.income === 0) {
    summary = 'No income recorded for this period.'
  } else if (s.avg.kept < 0) {
    summary = `Spending ${inr(-s.avg.kept)}/mo more than you earn.${top ? ` ${top.name} is your biggest outflow at ${inr(top.avg)}/mo.` : ''}`
  } else {
    summary = `Saving ${pct(s.keptPct ?? 0)} of income — ${inr(s.avg.kept)}/mo net.${top ? ` ${top.name} takes ${pct(topPct)} of income.` : ''}`
  }
  return { score: Math.max(1, Math.min(10, score)), summary, employment: s.employment }
}

export const calcInstantScore = args => scoreOf(summarise(args))

const monthList = months => months.map(m => MONTH[m - 1]).join(', ')
function periodLines(s, year) {
  return `Months with records: ${monthList(s.months) || 'none'} ${year}.
"Per month" figures are the average of: ${monthList(s.basis) || 'none'} ${year}.${s.unfinished.length
    ? `\n${monthList(s.unfinished)} is not finished yet, so it is left out of the averages.` : ''}`
}

// Money on record across all years: what is still invested, and what is left as cash.
function onRecord(allExpenses, allIncome, categories) {
  const { spend, invest } = splitSpendInvest(allExpenses, categories)
  return { invested: invest, cash: sum(allIncome) - spend - invest }
}

/**
 * The analysis request: numbered facts the app worked out, and a prompt that
 * lets the model pick facts by number instead of typing figures itself.
 */
export function buildAnalysis(args) {
  const { categories, year, userName, allExpenses = args.expenses, allIncome = args.income } = args
  const s = summarise(args)
  if (!s.months.length) throw new Error('Nothing is recorded for these months yet.')
  const instant = scoreOf(s)
  const name = firstName(userName)
  const facts = []
  const fact = (label, value, color = 'neutral') => facts.push({ id: `F${facts.length + 1}`, label, value, color })

  fact('Income per month', `${inr(s.avg.income)}/mo`)
  fact('Spending per month', `${inr(s.avg.spend)}/mo`, s.avg.kept < 0 ? 'red' : 'neutral')
  if (s.avg.kept < 0) fact('Short every month', `${inr(-s.avg.kept)}/mo`, 'red')
  else fact('Left after spending per month', `${inr(s.avg.kept)}/mo`, 'green')
  fact('Moved into investments per month', `${inr(s.avg.invest)}/mo`, s.avg.invest < 0 ? 'amber' : 'neutral')
  if (s.keptPct !== null) {
    fact('Share of income kept', pct(s.keptPct), s.keptPct >= 20 ? 'green' : s.keptPct >= 0 ? 'amber' : 'red')
    fact('Healthy target to keep (20% of income)', `${inr(s.avg.income * 0.2)}/mo`, 'amber')
    fact('Healthy limit for rent (30% of income)', `${inr(s.avg.income * 0.3)}/mo`, 'amber')
    fact('Healthy limit for all loans/EMIs (40% of income)', `${inr(s.avg.income * 0.4)}/mo`, 'amber')
  }
  const { invested, cash } = onRecord(allExpenses, allIncome, categories)
  fact('Still in investments today', `${inr(invested)} total`, invested < 0 ? 'red' : 'neutral')
  fact('Cash left on record, all years', `${inr(cash)} total`, cash < 0 ? 'red' : 'neutral')
  fact('Emergency fund target (6 months of spending)', `${inr(s.avg.spend * 6)} total`, 'amber')

  s.sources.forEach(src => fact(`Income from ${src.name}`, `${inr(src.avg)}/mo`))

  s.cats.forEach((cat, i) => {
    fact(`${cat.name} per month`, `${inr(cat.avg)}/mo`)
    if (s.avg.income > 0) fact(`${cat.name} share of income`, pct(cat.avg / s.avg.income * 100))
    if (cat.budget > 0) {
      const over = cat.avg - cat.budget
      fact(`${cat.name} budget`, `${inr(cat.budget)}/mo`)
      if (Math.round(over) > 0) fact(`${cat.name} over budget by`, `${inr(over)}/mo`, 'red')
      else fact(`${cat.name} under budget by`, `${inr(-over)}/mo`, 'green')
    }
    if (cat.before !== null && Math.abs(cat.last - cat.before) >= 500) {
      fact(`${cat.name} in ${MONTH[s.lastMonth - 1]}`, inr(cat.last), cat.last > cat.before ? 'red' : 'green')
      fact(`${cat.name} in a usual month before that`, `${inr(cat.before)}/mo`)
    }
    // The items behind the biggest categories, so advice can name the real cause.
    if (i < 6) cat.items.slice(0, 4).forEach(item => fact(`${cat.name}: ${item.name}`, `${inr(item.avg)}/mo`))
  })

  // Matched loosely, like detectEmployment: "Salary (net)" is still salary.
  const annualSalary = s.sources.filter(src => /salary/i.test(src.name)).reduce((t, src) => t + src.avg, 0) * 12
  const tax = calcIncomeTax(annualSalary)
  if (tax > 0) fact('Estimated income tax, if the salary entered is before tax (new regime)', `${inr(tax)}/year`, 'amber')

  const prompt = `You are a careful personal finance adviser for ${name}, who lives in India${s.employment === 'salaried' ? ' and earns a salary' : ''}.

PERIOD
${periodLines(s, year)}

FACTS (id | what it is | value). The app worked these out; they are correct.
${facts.map(f => `${f.id} | ${f.label} | ${f.value}`).join('\n')}

HOW TO READ THEM
- Money moved into investments is not spending. A negative figure there means money was taken out.
- Compare monthly figures only with monthly figures.
- ${name}'s own budget matters more than a general limit. Mention the rent or loan limit only for a category that is clearly rent or loans.
- One-off costs (hospital, a big purchase) are not habits. Do not tell ${name} to cut health, rent or loan payments; suggest what can really change.
- "Cash left" covers only what was recorded here, not the real bank balance.
- ${tax > 0 ? 'The tax figure is only an estimate. Section 80C does not reduce tax in the new regime.' : 'Do not mention income tax.'}

YOUR JOB
Give 3 to 6 insights, most urgent first, each about a different thing. Say why the money went there by naming the items behind it. Include one positive only if the facts show one.

RULES
- Do no arithmetic. Every ₹ amount or % you write must be copied from a fact above, for the same thing it describes. If the figure you want is not there, write the sentence without a figure.
- If something is not in the facts, do not guess it.
- Plain simple English, no jargon. Talk to ${name} directly.

Return only this JSON:
{
  "summary": "one sentence telling ${name} how they are doing, using 'you'",
  "insights": [
    {
      "type": "alert | warning | tip | positive",
      "priority": "high | medium | low",
      "title": "4 to 6 words",
      "facts": ["1 to 4 fact ids that prove it, such as F2"],
      "action": "exactly what to do, in 1 or 2 sentences"
    }
  ]
}`
  return { ...instant, facts, prompt }
}

// ── Checking what the model wrote ────────────────────────────────────────────
const UNIT = { k: 1e3, thousand: 1e3, l: 1e5, lakh: 1e5, lakhs: 1e5, lac: 1e5, cr: 1e7, crore: 1e7 }
const amountsIn = text => [...String(text).matchAll(/(?:₹|\bRs\.?)\s*([\d,]+(?:\.\d+)?)(?:\s*(k|thousand|lakhs?|lac|l|crore|cr)\b)?/gi)]
  .map(m => +m[1].replace(/,/g, '') * (UNIT[m[2]?.toLowerCase()] || 1))
const percentsIn = text => [...String(text).matchAll(/(\d+(?:\.\d+)?)\s*(?:%|per ?cent\b)/gi)].map(m => +m[1])

/** True when every ₹ amount and % in `text` is one the facts contain (1% off allows "about ₹13,000"). */
export function isGrounded(text, facts) {
  const known = facts.map(f => `${f.label} ${f.value}`).join('\n')
  const amounts = amountsIn(known), percents = percentsIn(known)
  return amountsIn(text).every(n => amounts.some(k => Math.abs(k - n) <= Math.max(1, k * 0.01)))
    && percentsIn(text).every(n => percents.some(k => Math.abs(k - n) <= 0.6))
}

/**
 * Turn the model's reply into what the screen shows. Figures come from the
 * facts, never from the model; an insight whose words carry a figure we didn't
 * give it is dropped. Throws when nothing usable is left, so the next model is tried.
 */
export function readAnalysis(text, { facts, score, summary, employment }) {
  const reply = JSON.parse(String(text).replace(/^\s*```(?:json)?\s*|```\s*$/gi, ''))
  const byId = new Map(facts.map(f => [f.id, f]))
  const insights = (Array.isArray(reply?.insights) ? reply.insights : [])
    .filter(ins => ins?.title && ins?.action && isGrounded(`${ins.title} ${ins.action}`, facts))
    .map(ins => ({
      type: ins.type, priority: ins.priority, title: String(ins.title), action: String(ins.action),
      numbers: [...new Set(Array.isArray(ins.facts) ? ins.facts : [])].map(id => byId.get(id)).filter(Boolean).slice(0, 4),
    }))
    .filter(ins => ins.numbers.length)
  if (!insights.length) throw new Error('The AI reply did not match your records. Please try again.')
  return {
    score, insights,
    summary: reply.summary && isGrounded(reply.summary, facts) ? String(reply.summary) : summary,
    _employment: employment,
  }
}

// ── Chat ─────────────────────────────────────────────────────────────────────

/**
 * Everything on record, already added up, so "how much on petrol in October?"
 * is a lookup and not a guess.
 * ponytail: sends every item each time (~10k tokens for two years); trim old years if it outgrows that.
 */
export function buildFinancialContext(args) {
  const { categories, selMonths, year, userName, now = new Date() } = args
  const { allExpenses = args.expenses, allIncome = args.income } = args
  const s = summarise(args)
  const running = (y, m) => y === now.getFullYear() && m === now.getMonth() + 1 && now.getDate() < new Date(y, m, 0).getDate()
  const name = firstName(userName)
  const investIds = investmentCategoryIds(categories)
  const yearOf = row => +(row.year || year)
  const years = [...new Set([...allExpenses, ...allIncome].map(yearOf))].sort((a, b) => b - a)

  const perMonth = rows => [...groupBy(rows, row => +row.month)].sort((a, b) => a[0] - b[0])
    .map(([m, list]) => `${MONTH[m - 1]} ${inr(sum(list))}`).join(', ')
  const line = (label, rows) => `${label}: ${perMonth(rows)} | year total ${inr(sum(rows))}`

  const yearBlock = y => {
    const exp = allExpenses.filter(e => yearOf(e) === y), inc = allIncome.filter(i => yearOf(i) === y)
    const months = [...new Set([...exp, ...inc].map(row => +row.month))].sort((a, b) => a - b)
    const totals = (label, e, i) => {
      const { spend, invest } = splitSpendInvest(e, categories)
      return `${label}: earned ${inr(sum(i))}, spent ${inr(spend)}, moved to investments ${inr(invest)}, left after spending ${inr(sum(i) - spend)}`
    }
    const catBlock = ([id, rows]) => {
      const cat = categories.find(c => c.id === id)
      const kind = investIds.has(id) ? ' (investment, not spending; minus = taken out)' : +cat?.budget > 0 ? ` (budget ${inr(+cat.budget)} a month)` : ''
      const over = +cat?.budget > 0 ? [...groupBy(rows, e => +e.month)].sort((a, b) => a[0] - b[0])
        .map(([m, list]) => [m, sum(list) - cat.budget]).filter(([, by]) => by > 0) : []
      return [line(`[${cat?.name || 'Uncategorized'}]${kind}`, rows),
        ...(over.length ? [`  over budget by: ${over.map(([m, by]) => `${MONTH[m - 1]} ${inr(by)}`).join(', ')}`] : []),
        ...byItem(rows).map(item => line(`  - ${item.name}`, item.rows))].join('\n')
    }
    return `===== ${y} =====
${totals(`Whole of ${y}`, exp, inc)}
${months.map(m => totals(`${MONTH[m - 1]} ${y}${running(y, m) ? ' (not finished yet)' : ''}`, exp.filter(e => +e.month === m), inc.filter(i => +i.month === m))).join('\n')}
INCOME ${y}
${[...groupBy(inc, i => i.source || 'Other')].map(([src, rows]) => line(`  - ${src}`, rows)).join('\n') || '  none recorded'}
CATEGORIES AND ITEMS ${y}
${[...groupBy(exp, e => e.categoryId)].sort((a, b) => sum(b[1]) - sum(a[1])).map(catBlock).join('\n') || '  none recorded'}`
  }

  const { invested, cash } = onRecord(allExpenses, allIncome, categories)
  return `You are a careful personal finance assistant for ${name}, who lives in India. Today is ${now.getDate()} ${MONTH[now.getMonth()]} ${now.getFullYear()}.

ON SCREEN NOW: ${selMonths.length === 12 ? 'all months' : monthList([...selMonths].sort((a, b) => a - b).map(m => m + 1))} ${year}. Answer for this period unless ${name} names another one.
${periodLines(s, year)}
Monthly income: ${inr(s.avg.income)}/month
Monthly spending: ${inr(s.avg.spend)}/month
Monthly moved to investments: ${inr(s.avg.invest)}/month
Monthly left after spending: ${inr(s.avg.kept)}/month${s.keptPct === null ? '' : ` (${pct(s.keptPct)} of income)`}
Period totals: earned ${inr(s.totals.income)}, spent ${inr(s.totals.spend)}, moved to investments ${inr(s.totals.invest)}

ALL YEARS TOGETHER: still in investments ${inr(invested)}, cash left on record ${inr(cash)} (only what was recorded here, not the bank balance).

RECORDS (already added up by the app)
${years.map(yearBlock).join('\n\n')}

RULES
- Use only the records above. Copy a total that is already there instead of adding it up again.
- For the best, worst, highest or lowest month, compare finished months only.
- If you must calculate, do it step by step, check it, and show the short sum in the answer.
- Always say which month or period an amount is for, and whether it is a total or per month.
- If it is not in the records, say so plainly. Never guess an amount. Records are per month, so exact dates are not known.
- The same item can be in more than one category: say which, or give both.
- If the question could mean two things, give the most likely answer and say what you assumed.
- Moving money into investments is not spending.
- For advice, name the real items and amounts behind it, and use ${name}'s own budgets where they exist.
- Reply in the language and script ${name} writes in (English, Hindi, Marathi or a mix). Keep it to 2-5 short sentences, or a short list with "•". Plain text only, no markdown.`
}
