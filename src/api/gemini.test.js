import { describe, it, expect, vi, afterEach } from 'vitest'
import { calcInstantScore, calcIncomeTax, buildFinancialContext, getAIInsights, getChatResponseStream } from './gemini'
import { buildAnalysis, readAnalysis, isGrounded, summarise } from '../utils/financeMath'

const CATS = [
  { id: 'c_food', name: 'Food', type: 'expense' },
  { id: 'c_inv', name: 'Investments & Savings', type: 'savings' },
]

describe('calcIncomeTax (India new regime FY25-26)', () => {
  it('is zero up to ₹12L taxable (rebate u/s 87A, ₹75k std deduction)', () => {
    expect(calcIncomeTax(1000000)).toBe(0)
    expect(calcIncomeTax(1275000)).toBe(0) // taxable = 12L exactly
  })
  it('is capped at the income over ₹12L just above the limit (marginal relief)', () => {
    expect(calcIncomeTax(1285000)).toBe(10400) // taxable 12.1L: ₹10,000 over + 4% cess
  })
  it('adds up every slab, then 4% cess', () => {
    expect(calcIncomeTax(1675000)).toBe(124800) // taxable 16L: (20k + 40k + 60k) × 1.04
    expect(calcIncomeTax(2075000)).toBe(208000) // taxable 20L: 200k × 1.04
    expect(calcIncomeTax(2575000)).toBe(343200) // taxable 25L: 330k × 1.04
  })
})

describe('calcInstantScore', () => {
  it('healthy saver: scores high, reports savings rate + employment', () => {
    const r = calcInstantScore({
      categories: CATS,
      income: [{ month: '1', source: 'Salary', amount: '100000' }],
      expenses: [
        { month: '1', categoryId: 'c_food', amount: '40000' },
        { month: '1', categoryId: 'c_inv', amount: '20000' },
      ],
      selMonths: [0],
    })
    expect(r.employment).toBe('salaried')
    expect(r.score).toBe(8) // base 5 +2 (>=20% saved) +1 (has investments)
    // Earned 1L, spent 40k on food, moved 20k into investments. Investing is a
    // transfer between their own pockets, not spending — so they kept 60k, not
    // 40k. This previously read "Saving 40%", counting the investment as spent
    // and understating the savings rate by exactly the amount invested.
    expect(r.summary).toContain('Saving 60%')
  })

  it('heavy investing is not penalised or reported as the biggest expense', () => {
    // Earns 1L, spends 20k, invests 60k. Investing must not win "biggest
    // category" (it is not an expense) and must not trip the ">50% of income
    // in one category" penalty — that check is about overspending on one thing.
    const r = calcInstantScore({
      categories: CATS,
      income: [{ month: '1', source: 'Salary', amount: '100000' }],
      expenses: [
        { month: '1', categoryId: 'c_food', amount: '20000' },
        { month: '1', categoryId: 'c_inv', amount: '60000' },
      ],
      selMonths: [0],
    })
    expect(r.summary).not.toContain('Investments')
    expect(r.summary).toContain('Food')
    expect(r.score).toBe(8) // base 5 +2 (80% saved) +1 (has investments), no -1
  })

  it('investing is not counted as spending', () => {
    const spendOnly = calcInstantScore({
      categories: CATS,
      income: [{ month: '1', source: 'Salary', amount: '100000' }],
      expenses: [{ month: '1', categoryId: 'c_food', amount: '40000' }],
      selMonths: [0],
    })
    const spendPlusInvest = calcInstantScore({
      categories: CATS,
      income: [{ month: '1', source: 'Salary', amount: '100000' }],
      expenses: [
        { month: '1', categoryId: 'c_food', amount: '40000' },
        { month: '1', categoryId: 'c_inv', amount: '25000' },
      ],
      selMonths: [0],
    })
    // Adding an investment must not change the savings rate — the money is
    // still theirs, it just moved from cash into an investment.
    expect(spendPlusInvest.summary).toContain('Saving 60%')
    expect(spendOnly.summary).toContain('Saving 60%')
  })

  it('deficit: scores low and says spending over income', () => {
    const r = calcInstantScore({
      categories: CATS,
      income: [{ month: '1', source: 'Freelance', amount: '50000' }],
      expenses: [{ month: '1', categoryId: 'c_food', amount: '80000' }],
      selMonths: [0],
    })
    expect(r.employment).toBe('freelancer')
    expect(r.score).toBeLessThan(5)
    expect(r.summary.toLowerCase()).toContain('more than you earn')
  })

  it('no income → explicit message', () => {
    const r = calcInstantScore({
      categories: CATS,
      income: [],
      expenses: [{ month: '1', categoryId: 'c_food', amount: '5000' }],
      selMonths: [0],
    })
    expect(r.summary).toBe('No income recorded for this period.')
  })

  it('only counts months inside the selected range', () => {
    const r = calcInstantScore({
      categories: CATS,
      income: [
        { month: '1', source: 'Salary', amount: '100000' },
        { month: '6', source: 'Salary', amount: '999999' }, // outside selMonths
      ],
      expenses: [{ month: '1', categoryId: 'c_food', amount: '40000' }],
      selMonths: [0], // only January
    })
    // June income must not leak in
    expect(r.summary).toContain('Saving')
    expect(r.summary).not.toContain('999')
  })
})

describe('buildFinancialContext', () => {
  it('produces a prompt with the user name and monthly figures', () => {
    const ctx = buildFinancialContext({
      categories: CATS,
      income: [{ month: '1', source: 'Salary', amount: '100000' }],
      expenses: [{ month: '1', categoryId: 'c_food', amount: '40000' }],
      selMonths: [0],
      year: 2030,
      userName: 'Nikhil',
    })
    expect(ctx).toContain('Nikhil')
    expect(ctx).toContain('2030')
    expect(ctx).toMatch(/Monthly income/i)
    expect(ctx).toContain('Food')
  })
})

// Oct and Nov finished, Dec still running. Petrol jumped in November.
const DATA = {
  categories: [
    { id: 'c_food', name: 'Food', type: 'expense', budget: 8000 },
    { id: 'c_fuel', name: 'Transport', type: 'expense' },
    { id: 'c_inv', name: 'Investments', type: 'savings' },
  ],
  income: [
    { year: '2026', month: '10', source: 'Salary', amount: '60000' },
    { year: '2026', month: '11', source: 'Salary', amount: '60000' },
  ],
  expenses: [
    { year: '2026', month: '10', categoryId: 'c_food', itemName: 'Groceries', amount: '10000' },
    { year: '2026', month: '11', categoryId: 'c_food', itemName: 'groceries ', amount: '10000' },
    { year: '2026', month: '10', categoryId: 'c_fuel', itemName: 'Petrol', amount: '2000' },
    { year: '2026', month: '11', categoryId: 'c_fuel', itemName: 'Petrol', amount: '6000' },
    { year: '2026', month: '11', categoryId: 'c_inv', itemName: 'Gold', amount: '5000' },
    { year: '2026', month: '12', categoryId: 'c_food', itemName: 'Groceries', amount: '500' },
  ],
  selMonths: [9, 10, 11], year: 2026, userName: 'Nikhil M', now: new Date(2026, 11, 5),
}
const factOf = (facts, label) => facts.find(f => f.label === label)

describe('summarise', () => {
  it('leaves the running month out of the averages but not out of the totals', () => {
    const s = summarise(DATA)
    expect(s.basis).toEqual([10, 11])
    expect(s.unfinished).toEqual([12])
    expect(s.avg.spend).toBe(14000)
    expect(s.totals.spend).toBe(28500)
  })
  it('counts the month as finished on its last day', () => {
    expect(summarise({ ...DATA, now: new Date(2026, 11, 31) }).basis).toEqual([10, 11, 12])
  })
  it('uses the running month when there is nothing else', () => {
    expect(summarise({ ...DATA, selMonths: [11] }).avg.spend).toBe(500)
  })
})

describe('the analysis', () => {
  const analysis = buildAnalysis(DATA)
  const reply = insights => JSON.stringify({ summary: 'Food is over budget.', insights })
  const good = { type: 'warning', priority: 'high', title: 'Food is over budget',
    facts: [factOf(analysis.facts, 'Food over budget by').id], action: 'Cut groceries by ₹2,000 a month.' }

  it('gives budgets, items and month changes as ready-made facts', () => {
    expect(factOf(analysis.facts, 'Food over budget by').value).toBe('₹2,000/mo')
    expect(factOf(analysis.facts, 'Food: Groceries').value).toBe('₹10,000/mo') // both spellings together
    expect(factOf(analysis.facts, 'Transport in Nov').value).toBe('₹6,000')
    expect(factOf(analysis.facts, 'Still in investments today').value).toBe('₹5,000 total')
  })
  it('shows figures from the records, whatever the model says', () => {
    const r = readAnalysis('```json\n' + reply([{ ...good, numbers: [{ label: 'x', value: '₹999' }] }]) + '\n```', analysis)
    expect(r.insights[0].numbers).toEqual([factOf(analysis.facts, 'Food over budget by')])
    expect(r.score).toBe(calcInstantScore(DATA).score)
  })
  it('drops an insight with an invented amount, and rejects a reply with nothing left', () => {
    const bad = { ...good, action: 'You will save ₹77,777 a year.' }
    expect(readAnalysis(reply([good, bad]), analysis).insights).toHaveLength(1)
    expect(() => readAnalysis(reply([bad]), analysis)).toThrow()
  })
  it('knows ₹14,000, Rs 14000 and ₹0.14 lakh are the same amount', () => {
    for (const t of ['₹14,000', 'Rs 14000', '₹0.14 lakh', '₹14k']) expect(isGrounded(t, analysis.facts)).toBe(true)
    expect(isGrounded('₹14,500', analysis.facts)).toBe(false)
    expect(isGrounded('43% of income', analysis.facts)).toBe(false)
  })
  it('says so when nothing is recorded', () => {
    expect(() => buildAnalysis({ ...DATA, selMonths: [0] })).toThrow(/Nothing is recorded/)
  })
})

describe('the chat records', () => {
  it('hold every item by month, budgets, and other years', () => {
    const ctx = buildFinancialContext({ ...DATA, allExpenses: [...DATA.expenses,
      { year: '2025', month: '3', categoryId: 'c_fuel', itemName: 'Petrol', amount: '1500' }] })
    expect(ctx).toContain('- Petrol: Oct ₹2,000, Nov ₹6,000 | year total ₹8,000')
    expect(ctx).toContain('[Food] (budget ₹8,000 a month)')
    expect(ctx).toContain('over budget by: Oct ₹2,000, Nov ₹2,000')
    expect(ctx).toContain('Dec 2026 (not finished yet): earned ₹0')
    expect(ctx).toContain('===== 2025 =====')
    expect(ctx).toContain('Today is 5 Dec 2026')
  })
})

describe('choosing a model', () => {
  afterEach(() => vi.unstubAllGlobals())
  const sse = text => new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}`) // no final newline
  it('moves on when one is busy, then does not wait for it again', async () => {
    const asked = []
    vi.stubGlobal('fetch', vi.fn(async url => {
      asked.push(decodeURIComponent(url).match(/models\/([^:]+)/)[1])
      return asked.length === 1 ? new Response('{}', { status: 503 }) : sse('Hello')
    }))
    const ask = () => getChatResponseStream({ messages: [{ role: 'user', text: 'hi' }], financialContext: '', onChunk() {} })
    expect(await ask()).toBe('Hello')
    await ask()
    expect(asked[1]).not.toBe(asked[0])
    expect(asked[2]).toBe(asked[1])
  })
  it('stops at once when the user is not signed in', async () => {
    const fetch = vi.fn(async () => new Response('{}', { status: 401 }))
    vi.stubGlobal('fetch', fetch)
    await expect(getAIInsights(DATA)).rejects.toMatchObject({ status: 401 })
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
