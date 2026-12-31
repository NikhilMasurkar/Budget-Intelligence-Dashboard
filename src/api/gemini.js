// All Gemini calls go through our Netlify Edge Function so the API key stays
// server-side (never bundled) and responses stream from the edge. Override with
// VITE_GEMINI_PROXY if hosted elsewhere.
import { auth } from '../firebase'
import { buildAnalysis, readAnalysis } from '../utils/financeMath'

// Pure maths lives in utils/financeMath; re-exported for existing importers.
export { calcIncomeTax, calcInstantScore, buildFinancialContext } from '../utils/financeMath'

// Attach a Firebase ID token so the edge function can gate on it.
// Falls back to an empty object if the user isn't signed in yet (shouldn't
// happen in practice — Gemini features are only shown post-auth).
async function authHeaders() {
  try {
    const token = await auth.currentUser?.getIdToken()
    return token ? { Authorization: `Bearer ${token}` } : {}
  } catch {
    return {}
  }
}
const PROXY = (() => {
  let p = import.meta.env.VITE_GEMINI_PROXY || '/api/gemini'
  if (p && !p.startsWith('/') && !p.startsWith('http')) {
    p = '/' + p
  }
  return p
})()

// Lives in constants so App can read it without pulling this module into the main chunk.
export { AI_ENABLED } from '../utils/constants'

function proxyUrl(path, { sse = false } = {}) {
  const qs = new URLSearchParams({ path })
  if (sse) qs.set('alt', 'sse')
  return `${PROXY}?${qs.toString()}`
}

// Best first, on what works on the free plan: in a December 2026 check of 14
// questions with known answers, 3.1-flash-lite got them all and was quickest; the
// full Flash models were often overloaded. A busy or retired model is skipped, and
// the "-latest" aliases keep this working after Google retires the named ones.
const MODELS = [
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
]
const REST_MS = 10 * 60 * 1000
const restUntil = {} // a model that just failed is left alone for a while, so the next question isn't slow too

/** Try each model until one gives a good answer. */
async function withBestModel(ask) {
  const now = Date.now()
  const rested = MODELS.filter(m => !(restUntil[m] > now))
  let lastError
  for (const modelId of rested.length ? rested : MODELS) {
    try {
      return await ask(modelId)
    } catch (e) {
      if (e.status === 401 || e.status === 403) throw e // not signed in or bad key: no model will do better
      lastError = e
      restUntil[modelId] = Date.now() + REST_MS
    }
  }
  throw lastError?.status || lastError?.name === 'AbortError'
    ? new Error('The AI is busy right now. Please try again in a few minutes.')
    : lastError
}

async function post(path, { sse, signal, body }) {
  const res = await fetch(proxyUrl(path, { sse }), {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', ...await authHeaders() },
    body: JSON.stringify(body)
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw Object.assign(new Error(err?.error?.message || `HTTP ${res.status}`), { status: res.status })
  }
  return res
}

// A little thinking makes the answers more careful; the token limit leaves room for it.
// includeThoughts gets the model's notes marked as notes, so textOf can leave them out.
const config = extra => ({ maxOutputTokens: 6000, thinkingConfig: { thinkingLevel: 'low', includeThoughts: true }, ...extra })
const textOf = data => (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('')

// The chat bubble shows plain text, so bold marks would appear as stars.
const plain = text => text.replace(/\*\*/g, '')

// ── Analysis ─────────────────────────────────────────────────────────────────
export async function getAIInsights(args) {
  const analysis = buildAnalysis(args)
  return withBestModel(async modelId => {
    const stop = new AbortController()
    const timer = setTimeout(() => stop.abort(), 25000)
    try {
      const res = await post(`models/${modelId}:generateContent`, {
        signal: stop.signal,
        body: {
          contents: [{ role: 'user', parts: [{ text: analysis.prompt }] }],
          generationConfig: config({ temperature: 0.2, responseMimeType: 'application/json' })
        }
      })
      return { ...readAnalysis(textOf(await res.json()), analysis), _model: modelId }
    } finally {
      clearTimeout(timer)
    }
  })
}

// ── Streaming chat ────────────────────────────────────────────────────────────
export async function getChatResponseStream({ messages, financialContext, onChunk }) {
  const contents = messages.filter(m => m.text && !m.failed).map(m => ({
    role: m.role === 'user' ? 'user' : 'model',
    parts: [{ text: m.text }]
  }))

  return withBestModel(async modelId => {
    // The limit is on silence, not on the whole answer: each new piece restarts it.
    const stop = new AbortController()
    let timer
    const waitFor = ms => { clearTimeout(timer); timer = setTimeout(() => stop.abort(), ms) }
    waitFor(12000)
    try {
      const res = await post(`models/${modelId}:streamGenerateContent`, {
        sse: true,
        signal: stop.signal,
        body: {
          systemInstruction: { parts: [{ text: financialContext }] },
          contents,
          generationConfig: config({ temperature: 0.2 })
        }
      })
      if (!res.body) throw new Error(`${modelId} returned no response body`)

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = '', fullText = ''
      for (;;) {
        const { done, value } = await reader.read()
        waitFor(12000)
        buffer += done ? '\n' : decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop()
        for (const line of lines) {
          if (!line.startsWith('data:')) continue
          let chunk = ''
          try { chunk = textOf(JSON.parse(line.slice(5))) } catch { /* keep-alive or [DONE] */ }
          if (chunk) { fullText += chunk; onChunk(plain(fullText)) }
        }
        if (done) break
      }
      if (!fullText) throw new Error('The AI gave an empty answer. Please try again.')
      return plain(fullText)
    } finally {
      clearTimeout(timer)
    }
  })
}
