import { useEffect, useRef, useState } from 'react'

const API = (import.meta.env.VITE_API_URL || 'http://127.0.0.1:8000').replace(/\/$/, '')

const SERVICES = [
  { name: 'Debit Card Replacement', icon: '💳', department: 'Card Operations', note: 'Replace a lost, damaged or expired card (simulation).' },
  { name: 'Cheque Book', icon: '📘', department: 'Cheque Operations', note: 'Request a cheque book (simulation).' },
  { name: 'Bank Statement', icon: '📄', department: 'Customer Service', note: 'Request an account statement (simulation).' },
]

const TRANSITIONS = {
  Submitted: ['Pending Verification', 'Rejected'],
  'Pending Verification': ['Verified', 'Rejected'],
  Verified: ['Approved', 'Rejected'],
  Approved: ['Processing'],
  Processing: ['Completed'],
  Completed: [],
  Rejected: [],
}

async function api(path, options = {}) {
  let response
  try {
    response = await fetch(`${API}${path}`, {
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
    })
  } catch {
    throw new Error('Unable to reach the banking API. Check that the FastAPI server is running.')
  }
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(typeof data?.detail === 'string' ? data.detail : `Request failed (${response.status})`)
    error.status = response.status
    throw error
  }
  return data
}

function money(value) {
  return new Intl.NumberFormat('en-PK', { style: 'currency', currency: 'PKR', maximumFractionDigits: 2 }).format(Number(value) || 0)
}

function dateText(value) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' })
}

function Brand({ onHome }) {
  return <button className="brand" type="button" onClick={onHome} aria-label="BankAssist AI home">
    <span className="brand-mark">◈</span>
    <span>BankAssist<span className="brand-accent">AI</span><small>BANKING SERVICE PORTAL</small></span>
  </button>
}

function Badge({ value }) {
  const tone = ['Completed', 'Approved', 'Verified'].includes(value) ? 'good' : value === 'Rejected' ? 'bad' : 'medium'
  return <span className={`status status-${tone}`}>{value}</span>
}

const QUICK_QUESTIONS = [
  ['Cheque book', 'How do I request a cheque book?'],
  ['Replace card', 'I lost my debit card. Explain the replacement process and security precautions.'],
  ['Statement', 'How do I get a bank statement?'],
]

const ACCOUNT_QUESTIONS = [
  ['My balance', 'Show my balance'],
  ['Transactions', 'Show my recent transactions'],
  ['My requests', 'Track my requests'],
]

const REQUEST_QUESTIONS = [
  ['Cheque book', 'Prepare a cheque book request'],
  ['Replace card', 'Replace my debit card'],
  ['Statement', 'Prepare a bank statement'],
]

const ticketNumber = id => 'BA-' + String(id).padStart(4, '0')
const post = (path, body, signal) => api(path, {
  method: 'POST', body: JSON.stringify(body), signal, cache: 'no-store',
})

async function checkCustomer(customerId, signal) {
  const { user } = await api('/api/me', { cache: 'no-store', signal })
  if (user?.role !== 'customer' || user.id !== customerId) {
    throw Object.assign(new Error('Your session changed. Please sign in again.'), { status: 401 })
  }
}

function accountReply(data) {
  const { kind, rows, ticket } = data
  if (!Array.isArray(rows)) throw new Error('Account information is unavailable.')
  let text
  if (kind === 'balance') {
    text = rows.map(row =>
      row.account_type + ' •••• ' + row.last_four + '\n' +
      (row.balance == null ? 'Balance unavailable' : money(row.balance))
    ).join('\n\n') || 'You have no linked accounts.'
  } else if (kind === 'transactions') {
    text = rows.length ? 'Recent transactions\n\n' + rows.map(row =>
      dateText(row.created_at) + ' · •••• ' + row.account_last_four + '\n' +
      row.transaction_type + ' · ' + money(row.amount)
    ).join('\n\n') : 'You have no recent transactions.'
  } else if (kind === 'tickets') {
    text = rows.map(row =>
      ticketNumber(row.id) + ' · ' + row.request_type + '\n' + row.assigned_department + ' · ' + row.status
    ).join('\n\n') || (ticket != null
      ? 'I could not find that ticket in your requests. Check its BA number.'
      : 'You have no service requests yet.')
    if (rows.length && ticket == null) text = 'Latest requests\n\n' + text
  } else {
    throw new Error('I could not identify that task. Please choose one of the shortcuts.')
  }
  return { who: 'bot', text, checked: new Date().toLocaleTimeString('en-PK', { hour: '2-digit', minute: '2-digit' }) }
}

async function askAssistant(text, customerId, pending, signal) {
  if (customerId != null) {
    await checkCustomer(customerId, signal)
    const result = await post('/api/agent', { message: text, pending }, signal)
    await checkCustomer(customerId, signal)
    if (result.kind === 'message') return { who: 'bot', text: result.answer }
    if (result.kind === 'review' && pending && result.service === pending) {
      return { review: pending }
    }
    if (result.kind === 'offer' && SERVICES.some(service => service.name === result.service)) {
      const sources = policySources(result.sources)
      return { who: 'bot', text: result.answer, offer: result.service, sources: sources.length ? sources : null }
    }
    if (result.kind !== 'policy') return accountReply(result)
  } else if (/\b(?:ba[ -]?\d+|my (?:requests?|transactions?|balance|tickets?)|track my|prepare|order|replace my|arrange a replacement)\b/i.test(text)) {
    const lost = /\b(?:lost|stolen|missing|misplaced)\b/i.test(text)
    return { who: 'bot', text: (lost ? 'Contact the bank through a verified support channel promptly. This chatbot cannot freeze a real card. ' : '') +
      'Please sign in through Customer login to view your records or prepare a request.' }
  }
  // Policy questions never include the session, personal results or previous messages.
  const reply = policyReply(await api('/api/chat', {
    method: 'POST', credentials: 'omit', body: JSON.stringify({ message: text }), signal,
  }))
  if (customerId != null && reply.sources) {
    const options = {
      'Lost or Damaged Debit Card': 'Debit Card Replacement',
      'Cheque Book Requests': 'Cheque Book',
      'Bank Statement Requests': 'Bank Statement',
    }
    const matches = reply.sources.map(s => options[s.title]).filter(name => typeof name === 'string')
    if (matches.length === 1 && !/\b(?:don't|do not|cancel|never|no need|not now|avoid)\b/i.test(text)) {
      reply.offer = matches[0]
      reply.text += '\n\nWould you like to review a ' + reply.offer + ' request?'
    }
  }
  return reply
}

// Apply wording changes only to system text. Never edit customer chat input.
function systemText(value) {
  if (typeof value !== 'string') return ''
  return value.trim()
    .replace(/^\[DEMO\]\s*/i, '')
    .replace(/^(?:For|In) this fictional bank demo,\s+(\w)/i, (_, first) => first.toUpperCase())
    .replace(/\bfictional bank demo\b/gi, 'fictional bank')
    .replace(/\bdemo(?:nstration)?(?=\s+(?:account|bank|customer|card|system|portal)s?\b)/gi,
      word => word[0] === 'D' ? 'Simulated' : 'simulated')
    .replace(/(^|[\s("'])(demo(?:nstration)?)(?=$|[\s,;:!?)"']|\.(?:\s|$))/gi,
      (_, prefix, word) => prefix + (word[0] === 'D' ? 'Simulation' : 'simulation'))
}

function displayName(user) {
  const labels = {
    'customer@bankassist.example': 'Customer',
    'cards@bankassist.example': 'Card Officer',
    'cheques@bankassist.example': 'Cheque Officer',
    'service@bankassist.example': 'Service Officer',
    'admin@bankassist.example': 'Administrator',
  }
  const label = labels[user.email]
  return label && user.full_name === `Demo ${label}` ? label : user.full_name
}

function policySources(rows) {
  return Array.isArray(rows) ? rows.map(source => ({
    title: systemText(source?.title),
    excerpt: systemText(source?.excerpt),
    truncated: source?.excerpt?.length === 250,
  })).filter(source => source.title && source.excerpt) : []
}

function policyReply(data) {
  const answer = systemText(data?.answer)
  if (answer && data.mode === 'no_match') return { who: 'bot', text: answer }
  const sources = policySources(data?.sources)
  if (!answer || data.mode !== 'rag' || !sources.length) {
    throw new Error('The assistant returned an incomplete response. Please try again.')
  }
  return { who: 'bot', text: answer, sources }
}

function PolicySources({ sources }) {
  function revealSources(event) {
    const details = event.currentTarget
    const panel = details.closest('.chat-messages')
    if (!details.open || !panel) return
    // Scroll inside the conversation, keeping the source heading visible.
    const box = panel.getBoundingClientRect()
    const list = details.getBoundingClientRect()
    if (list.bottom > box.bottom) {
      panel.scrollTop += Math.max(0, Math.min(list.top - box.top, list.bottom - box.bottom))
    }
  }

  return <details onToggle={revealSources} style={{ marginTop: '0.65rem', fontSize: '0.9em' }}>
    <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
      {sources.length === 1 ? 'View policy source' : `View ${sources.length} policy sources`}
    </summary>
    {sources.map(({ title, excerpt, truncated }, index) =>
      <div key={index} style={{ marginTop: '0.6rem', borderLeft: '2px solid currentColor', paddingLeft: '0.65rem' }}>
        <strong>{title}</strong>
        <div style={{ marginTop: '0.15rem' }}>{excerpt}{truncated ? '…' : ''}</div>
      </div>
    )}
  </details>
}

// Both entry points use the same server-issued review. Only the button below confirms.
function useRequestReview(user, reload, notify) {
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)

  async function prepare(name, source) {
    if (lock.current || draft) throw new Error('Finish the current review first.')
    lock.current = true
    setBusy(true)
    try {
      await checkCustomer(user.id)
      const data = await post('/api/requests/prepare', { request_type: name })
      await checkCustomer(user.id)
      if (!data.review_token || data.request_type !== name || !data.department) {
        throw new Error('The review could not be verified. Please try again.')
      }
      setDraft({ ...data, source })
    } finally {
      lock.current = false
      setBusy(false)
    }
  }

  async function finish(confirm) {
    if (lock.current || !draft) return
    lock.current = true
    setBusy(true)
    try {
      await checkCustomer(user.id)
      const body = { review_token: draft.review_token, request_type: draft.request_type }
      if (!confirm) {
        await post('/api/requests/cancel', body)
        setDraft(null)
        return { who: 'bot', text: 'Review cancelled. No ticket was created.' }
      }
      const saved = await post('/api/requests', { ...body, confirmed: true })
      if (!saved.id) throw new Error('Missing receipt')
      setDraft(null)
      const ticket = ticketNumber(saved.id)
      const text = ticket + ' · ' + saved.status + '\n' + saved.request_type + ' · ' + saved.department +
        '\nTrack this ticket in My requests. Staff verification is required.'
      notify(ticket + ' · ' + saved.status + ' · ' + saved.department)
      // A dashboard refresh failure must not invite a second submission.
      await reload()
      return { who: 'bot', text, ticket }
    } catch (err) {
      if ([401, 403, 409].includes(err.status)) {
        setDraft(null)
        throw err
      }
      throw new Error(confirm
        ? 'I could not verify the result. Check My service requests. Retrying this same review will reuse the ticket.'
        : 'I could not cancel this review. Please retry.')
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return { draft, busy, prepare, finish }
}

function RequestReview({ flow, onFinish }) {
  const { draft, busy } = flow
  const panel = useRef(null)
  useEffect(() => {
    panel.current?.focus({ preventScroll: true })
  }, [])
  return <div className="review-box" tabIndex={-1} ref={panel} role="group" aria-label="Review service request"
    style={{ flexShrink: 0, borderRadius: '14px', padding: '1rem', background: '#f3f7ff', color: '#152f59', border: '1px solid #ccdaf4' }}>
    <small style={{ color: '#365899', fontWeight: 700 }}>REVIEW REQUEST</small>
    <strong style={{ display: 'block', marginTop: '0.35rem' }}>{draft.request_type}</strong>
    <p style={{ lineHeight: 1.55 }}>Department: {draft.department}<br />Staff verification required<br />
      Review expires at {new Date(draft.expires_at).toLocaleTimeString('en-PK', { hour: '2-digit', minute: '2-digit' })}</p>
    <p style={{ fontSize: '0.9em' }}>Confirm request creates a simulated ticket and alerts staff. If enabled, a test email goes to the configured Gmail account.</p>
    <div className="review-actions" style={{ display: 'flex', gap: '0.55rem', flexWrap: 'wrap' }}>
      <button type="button" className="secondary small" disabled={busy} onClick={() => onFinish(false)}>Cancel</button>
      <button type="button" className="primary small" disabled={busy} onClick={() => onFinish(true)}>
        {busy ? 'Please wait…' : 'Confirm request'}
      </button>
    </div>
  </div>
}

function ChatBox({ customerId, flow }) {
  const personal = customerId != null
  const [activity, setActivity] = useState('')
  const [question, setQuestion] = useState('')
  const [messages, setMessages] = useState([
    { who: 'bot', text: personal
      ? 'Try “I lost my ATM card. Can you arrange a replacement?” or ask about your balance, transactions or requests.'
      : 'Hello! Ask me about debit cards, cheque books, statements or other banking policies.' },
  ])
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(null)
  const activeRequest = useRef(null)
  const reviewingChat = flow?.draft?.source === 'chat' 
  const history = useRef(null)

  useEffect(() => () => {
    activeRequest.current?.abort()
    activeRequest.current = null
  }, [])

  useEffect(() => {
    const box = history.current
    if (box?.lastElementChild) {
      // Keep the start of a long reply in view without moving the whole page.
      box.scrollTop = box.scrollHeight - Math.max(box.clientHeight, box.lastElementChild.offsetHeight)
    }
  }, [messages, busy, failure, reviewingChat])

  const reviewing = reviewingChat
  const locked = busy || flow?.busy || Boolean(flow?.draft)
  const latest = messages.at(-1)

  function showFailure(err, retry = null) {
    let reason = err.message
    if (err.status === 401 || err.status === 403) {
      setMessages([])
      reason = 'Please refresh the page and sign in again to use your account.'
      retry = null
    } else if (err.status === 503) {
      reason = 'The AI service is unavailable. Please try again shortly.'
    } else if (err.status === 409 || err.status === 400) {
      retry = null
    }
    setFailure({ retry, reason })
  }

  async function finishReview(confirm) {
    setFailure(null)
    try {
      const result = await flow.finish(confirm)
      if (result) setMessages(current => [...current, result])
    } catch (err) {
      showFailure(err)
    }
  }

  async function send(value, retry = null) {
    const text = value.trim()
    if (activeRequest.current || flow?.busy || text.length < 2 || text.length > 500) return
    if (value === question) setQuestion('')
    if (reviewing) {
      if (/^(?:cancel|no|never ?mind|stop|cancel it|no thanks)[.!, ]*$/i.test(text)) {
        await finishReview(false)
      } else {
        setFailure({ reason: 'Choose Confirm request or Cancel on the review. A chat message cannot submit it.' })
      }
      return
    }
    if (flow?.draft) {
      setFailure({ reason: 'Finish or cancel the review under New service request first.' })
      return
    }
    if (/(?:\d[ -]?){12,19}|\b(?:pin|otp|cvv|passcode|password)\b(?:\s*[:=]\s*|\s+is\s+|\s+(?=\d)|\s+(?=\S*[0-9@!#$%]))\S+/i.test(text)) {
      setMessages(current => [...current, { who: 'bot', text: 'For your privacy, leave out credentials and full card or account numbers.' }])
      setFailure(null)
      return
    }
    const pending = retry?.pending ?? latest?.offer ?? null
    const message = latest?.ticket && /^(?:track it|where is it|status|what is its status)[?.! ]*$/i.test(text)
      ? 'Track ' + latest.ticket : text
    const controller = new AbortController()
    activeRequest.current = controller
    const timer = window.setTimeout(() => controller.abort(), 160000)
    setActivity(personal ? 'Checking your request…' : 'Checking banking policies…')
    setBusy(true)
    setFailure(null)
    if (!retry) setMessages(current => [...current, { who: 'user', text }])
    try {
      const reply = await askAssistant(message, customerId, pending, controller.signal)
      if (activeRequest.current !== controller) return
      if (reply.review) {
        await flow.prepare(reply.review, 'chat')
      } else {
        setMessages(current => [...current, reply])
      }
    } catch (err) {
      if (activeRequest.current !== controller) return
      showFailure(controller.signal.aborted ? new Error('The assistant took too long. Please try again.') : err,
        { text: message, pending })
    } finally {
      window.clearTimeout(timer)
      if (activeRequest.current === controller) {
        activeRequest.current = null
        setBusy(false)
      }
    }
  }

  return <div className="chat-card">
    <div className="chat-heading">
      <span className="assistant-avatar">✦</span>
      <span><strong>BankAssist Assistant</strong><small>{personal ? 'My account · Banking policies' : 'Banking policies · RAG'}</small></span>
      <span className="online-dot" aria-hidden="true" style={failure || busy || messages.length === 1 ? { background: failure ? '#c56642' : '#95a5ae', boxShadow: 'none' } : undefined} />
    </div>
    <div className="chat-messages" ref={history} role="log" aria-label={personal ? 'Customer conversation' : 'Policy conversation'} aria-live="polite"
      style={{ maxHeight: 'min(55vh, 28rem)', overflowY: 'auto', overflowWrap: 'anywhere' }}>
      {messages.map((item, index) =>
        <div key={index} className={`bubble bubble-${item.who}`} style={{ flexShrink: 0 }}>
          <div style={{ whiteSpace: 'pre-wrap' }}>{item.text}</div>
          {item.sources && <PolicySources sources={item.sources} />}
          {item.checked && <small style={{ display: 'block', marginTop: '0.45rem' }}>Checked at {item.checked}</small>}
          {index === messages.length - 1 && item.offer && !locked && <div style={{ marginTop: '0.7rem', display: 'flex', flexWrap: 'wrap', gap: '0.45rem' }}>
            <button type="button" className="primary small" onClick={() => send('Yes, please')}>Review request</button>
            <button type="button" className="secondary small" onClick={() => send('No thanks')}>No thanks</button>
          </div>}
          {index === messages.length - 1 && item.ticket && !locked && <div style={{ marginTop: '0.6rem' }}>
            <button type="button" className="secondary small" onClick={() => send('Track ' + item.ticket)}>Track {item.ticket}</button>
          </div>}
        </div>
      )}
      {reviewing && <RequestReview flow={flow} onFinish={finishReview} />}
      {busy && <div className="bubble bubble-bot" role="status" style={{ flexShrink: 0 }}>{activity}</div>}
      {failure && <div className="bubble bubble-bot" style={{ flexShrink: 0 }}>
        <div role="alert">{failure.reason}</div>
        {failure.retry && !locked && <button type="button" className="text-button" style={{ marginTop: '0.4rem' }} onClick={() => send(failure.retry.text, failure.retry)}>Try again</button>}
      </div>}
    </div>
    {personal && <div className="quick-questions" style={{ flexWrap: 'wrap', rowGap: '0.4rem' }}>
      {ACCOUNT_QUESTIONS.map(([label, text]) =>
        <button key={label} type="button" disabled={locked} onClick={() => send(text)}>{label}</button>
      )}
    </div>}
    <div className="quick-questions">
      {(personal ? REQUEST_QUESTIONS : QUICK_QUESTIONS).map(([label, text]) =>
        <button key={label} type="button" disabled={locked} onClick={() => send(text)}>{label}</button>
      )}
    </div>
    <form className="chat-send" onSubmit={event => { event.preventDefault(); send(question) }}>
      <input aria-label="Ask a banking service question" value={question} onChange={event => setQuestion(event.target.value)}
        placeholder={reviewing ? 'Use the buttons above or type Cancel' : 'Ask about banking services…'} autoComplete="off" minLength={2} maxLength={500} required />
      <button type="submit" disabled={busy || flow?.busy || question.trim().length < 2}>{busy ? 'Waiting…' : 'Send ↗'}</button>
    </form>
    <p className="chat-disclaimer">Never share passwords, PINs, OTPs, CVVs or personal banking details in chat.</p>
  </div>
}

// Portal keys match the role names accepted by FastAPI's /api/login endpoint.
const LOGIN_PORTALS = {
  customer: {
    label: 'Customer',
    icon: '👤',
    heading: 'Your accounts and requests',
    description: 'View your accounts, review recent transactions and follow the progress of your requests.',
    features: ['Check balances and transactions', 'Request a card, cheque book or statement', 'Track each service request'],
  },
  employee: {
    label: 'Staff',
    icon: '🛡️',
    heading: 'Your department workspace',
    description: 'Review customer requests assigned to your department and record each step of the verification process.',
    features: ['Review assigned requests', 'Update ticket status', 'Read department notifications'],
  },
  admin: {
    label: 'Admin',
    icon: '⚙️',
    heading: 'Service overview',
    description: 'Monitor customer requests and follow progress across all departments.',
    features: ['View requests across departments', 'Check open and completed totals', 'Review ticket status in read-only mode'],
  },
}

function Login({ portal, onLogin }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const { label, icon, heading, description, features } = LOGIN_PORTALS[portal]

  async function submit(event) {
    event.preventDefault()
    if (busy) return
    setError('')
    setBusy(true)
    try {
      await onLogin({ email: email.trim().toLowerCase(), password, portal })
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return <main className="login-page">
    <div className="login-layout">
      <section className="login-story">
        <span className="eyebrow">BANKASSIST AI · SERVICE PLATFORM</span>
        <h1>{heading}</h1>
        <p>{description}</p>
        {features.map(feature => <div className="story-feature" key={feature}>✓ {feature}</div>)}
        <div className="login-story-foot">Educational simulation · Fictional customer records</div>
      </section>
      <section className="login-panel" aria-labelledby="login-heading">
        <div className="login-icon" aria-hidden="true">{icon}</div>
        <span className="section-label">ACCOUNT ACCESS</span>
        <h2 id="login-heading">{label} sign in</h2>
        <p className="muted">Enter the email and password for your {label.toLowerCase()} account.</p>
        <form onSubmit={submit} style={{ marginTop: '1.25rem' }}>
          <label>Email address
            <input required type="email" value={email} onChange={event => setEmail(event.target.value)} placeholder="name@example.com" autoComplete="username" maxLength={200} />
          </label>
          <label>Password
            <span className="password-field">
              <input required type={showPassword ? 'text' : 'password'} value={password} onChange={event => setPassword(event.target.value)} placeholder="Enter your password" autoComplete="current-password" maxLength={200} />
              <button type="button" onClick={() => setShowPassword(value => !value)} aria-label={showPassword ? 'Hide password' : 'Show password'}>{showPassword ? 'Hide' : 'Show'}</button>
            </span>
          </label>
          {error && <p className="error" role="alert">{error}</p>}
          <button className="primary full login-submit" disabled={busy} type="submit">{busy ? 'Signing in…' : 'Sign in securely →'}</button>
        </form>
        <div className="login-hint">Use your assigned account. Contact your administrator if you need help signing in.</div>
      </section>
    </div>
  </main>
}

function Home({ onLogin }) {
  return <>
    <style>{`
      /* Keep the three portal buttons together when the header needs a second row. */
      @media (max-width: 920px) {
        .site-header[data-page="home"] { height: auto; }
        .site-header[data-page="home"] .header-inner {
          display: flex; flex-wrap: wrap; height: auto; justify-content: center;
          gap: 0.65rem; padding-block: 0.75rem;
        }
        .site-header[data-page="home"] .header-inner nav {
          display: flex; flex-basis: 100%; justify-content: center; flex-wrap: wrap; gap: 0.4rem;
        }
        .site-header[data-page="home"] nav .nav-link { display: none; }
        .site-header[data-page="home"] nav button:not(.nav-link) {
          display: inline-flex; justify-content: center; align-items: center;
          padding: 0.6rem clamp(0.35rem, 2vw, 0.85rem); min-height: 42px;
          font-size: clamp(0.75rem, 3.25vw, 0.9rem); white-space: nowrap;
        }
      }
    `}</style>
    <section className="hero">
      <div className="hero-copy">
        <span className="eyebrow"><span className="tiny-circle" /> DIGITAL BANKING SUPPORT</span>
        <h1>Banking assistance,<br /><span>intelligently simplified.</span></h1>
        <p>Explore banking services, submit requests and track updates through one connected service platform.</p>
        <div className="hero-actions" style={{ flexWrap: 'wrap' }}>
          <button className="primary" onClick={() => onLogin('customer')}>Customer portal <span>→</span></button>
          <button className="secondary" onClick={() => onLogin('employee')}>Staff portal <span>↗</span></button>
          <button className="secondary" type="button" onClick={() => onLogin('admin')}>Admin portal <span>↗</span></button>
        </div>
        <div className="hero-points"><span>✓ Service request tracking</span><span>✓ Department routing</span><span>✓ Role-based access</span></div>
      </div>
      <div className="hero-art">
        <div className="orb orb-one" /><div className="orb orb-two" />
        <div className="float-badge float-a">✓ Request tracking</div>
        <div className="hero-card">
          <div className="card-kicker">BANKASSIST · SERVICE CENTER <span>•••</span></div>
          <div className="hero-card-title">Your banking services</div>
          <div className="account-balance-label">Available request types</div>
          <div className="balance-number">03 <span>services</span></div>
          <div className="card-divider" />
          <div className="mini-lines"><div><span>💳</span> Debit card replacement <b>→</b></div><div><span>📘</span> Cheque book request <b>→</b></div><div><span>📄</span> Bank statement <b>→</b></div></div>
        </div>
        <div className="float-badge float-badge-bottom">✦ Assisted banking support</div>
      </div>
    </section>
    <section className="feature-section" id="services">
      <div className="section-label">HOW IT WORKS</div>
      <h2>One platform. Three experiences.</h2>
      <div className="feature-grid">
        <article className="feature-card"><span className="feature-emoji">🌐</span><h3>Visitors</h3><p>Explore supported banking services and ask common questions without signing in.</p><span className="mini-tag">Public access</span></article>
        <article className="feature-card"><span className="feature-emoji">👤</span><h3>Customers</h3><p>View fictional account records, submit service requests and monitor progress.</p><span className="mini-tag">Customer login</span></article>
        <article className="feature-card"><span className="feature-emoji">🛡️</span><h3>Bank employees</h3><p>Review departmental tickets, update request status and track internal notifications.</p><span className="mini-tag">Staff login</span></article>
      </div>
    </section>
    <section className="assistant-section" id="assistant">
      <div className="assistant-intro"><span className="section-label">VIRTUAL ASSISTANT</span><h2>Questions?<br />Just ask.</h2><p>Get quick answers about available banking services and how to submit requests.</p><div className="note-box">Ask about a service, then open the policy sources below the answer. Sign in to view your own records or submit a request.</div></div>
      <ChatBox />
    </section>
  </>
}

function RequestTable({ requests, showCustomer = false, onChange, busyId }) {
  const columns = 5 + (showCustomer ? 1 : 0) + (onChange ? 1 : 0)
  return <div className="table-wrap"><table>
    <thead><tr><th>Ticket</th>{showCustomer && <th>Customer</th>}<th>Service</th><th>Department</th><th>Status</th><th>Date</th>{onChange && <th>Review</th>}</tr></thead>
    <tbody>{requests.length ? requests.map(request => <tr key={request.id}>
      <td className="ticket-id">BA-{String(request.id).padStart(4, '0')}</td>
      {showCustomer && <td>{request.customer_name === 'Demo Customer' ? 'Customer' : request.customer_name}</td>}
      <td>{request.request_type}</td><td>{request.assigned_department}</td><td><Badge value={request.status} /></td><td className="date-cell">{dateText(request.created_at)}</td>
      {onChange && <td>{TRANSITIONS[request.status]?.length ? <select aria-label={`Update ticket ${request.id}`} value="" disabled={busyId === request.id} onChange={event => { if (event.target.value) onChange(request, event.target.value) }}><option value="">Update status…</option>{TRANSITIONS[request.status].map(status => <option key={status} value={status}>{status}</option>)}</select> : <span className="muted">Closed</span>}</td>}
    </tr>) : <tr><td colSpan={columns} className="empty-row">No service requests found.</td></tr>}</tbody>
  </table></div>
}

function CustomerDashboard({ user, requests, accounts, transactions, overviewError, reload, notify }) {
  const [type, setType] = useState(SERVICES[0].name)
  const selected = SERVICES.find(item => item.name === type)
  const flow = useRequestReview(user, reload, notify)
  const formReview = flow.draft?.source === 'form'

  async function finishForm(confirm) {
    try {
      const result = await flow.finish(confirm)
      if (!confirm && result) notify(result.text)
    } catch (err) { notify(err.message, true) }
  }

  return <>
    <div className="dashboard-heading"><div><span className="section-label">CUSTOMER DASHBOARD</span><h1>Welcome back, {displayName(user).split(' ')[0]} 👋</h1><p className="muted">Manage your accounts and banking service requests.</p></div><span className="demo-chip">SIMULATED BANKING</span></div>
    <div className="metric-grid">
      <div className="metric-card"><span>Total requests</span><strong>{requests.length}</strong><small>Submitted service tickets</small></div>
      <div className="metric-card"><span>In progress</span><strong>{requests.filter(item => !['Completed', 'Rejected'].includes(item.status)).length}</strong><small>Awaiting processing</small></div>
      <div className="metric-card"><span>Completed</span><strong>{requests.filter(item => item.status === 'Completed').length}</strong><small>Processed requests</small></div>
    </div>
    <section className="panel account-section">
      <div className="panel-header"><div><h2>My accounts</h2><p>Balances and account details are simulated.</p></div><button className="secondary small" onClick={reload}>↻ Refresh</button></div>
      {overviewError && <p className="error">Account information unavailable: {overviewError}</p>}
      <div className="account-grid">{accounts.length ? accounts.map(account => <div className="account-tile" key={account.id}>
        <div className="account-tile-top"><span>{account.account_type} account</span><span className="account-state">{account.status}</span></div>
        <p className="account-masked">Account •••• {account.last_four}</p>
        <small>Available balance (fictional)</small><strong>{money(account.balance)}</strong>
      </div>) : !overviewError && <p className="muted">No accounts are linked to this profile.</p>}</div>
    </section>
    <div className="dashboard-columns">
      <section className="panel"><div className="panel-header"><div><h2>New service request</h2><p>Select the service you need.</p></div><span className="panel-glyph">＋</span></div>
        <label className="field-label">Select service<select disabled={flow.busy || Boolean(flow.draft)} value={type} onChange={event => setType(event.target.value)}>{SERVICES.map(service => <option key={service.name} value={service.name}>{service.name}</option>)}</select></label>
        <div className="service-preview"><span className="service-icon">{selected.icon}</span><div><strong>{selected.name}</strong><small>{selected.note}</small><small>Department: {selected.department}</small></div></div>
        {formReview ? <RequestReview flow={flow} onFinish={finishForm} /> :
          <button className="primary full" disabled={flow.busy || Boolean(flow.draft)}
            onClick={() => flow.prepare(type, 'form').catch(err => notify(err.message, true))}>
            {flow.draft ? 'Review open in chat' : flow.busy ? 'Please wait…' : 'Continue →'}
          </button>}
      </section>
      <section className="panel"><div className="panel-header"><div><h2>How requests are handled</h2><p>Track each step of the simulated service process.</p></div></div>
        <div className="step-row"><b>01</b><span><strong>Submit a request</strong><small>Choose a service and confirm your details</small></span></div>
        <div className="step-row"><b>02</b><span><strong>Department routing</strong><small>The request is assigned to the relevant team</small></span></div>
        <div className="step-row"><b>03</b><span><strong>Verification and review</strong><small>Authorized staff update the request status</small></span></div>
        <div className="step-row"><b>04</b><span><strong>Track progress</strong><small>Monitor updates from your dashboard</small></span></div>
      </section>
    </div>
    <section className="panel table-panel"><div className="panel-header"><div><h2>My service requests</h2><p>Recent requests and their current status.</p></div><button className="secondary small" onClick={reload}>↻ Refresh</button></div><RequestTable requests={requests} /></section>
    <section className="panel table-panel"><div className="panel-header"><div><h2>Recent transactions</h2><p>View recent credits and debits on your accounts.</p></div></div><div className="table-wrap"><table><thead><tr><th>Date</th><th>Description</th><th>Account</th><th>Type</th><th>Amount</th></tr></thead><tbody>{transactions.length ? transactions.map(tx => <tr key={tx.id}><td>{dateText(tx.created_at)}</td><td>
      {(tx.description || '').trim().replace(
        /^(?:\[demo\]|demo(?=\s|$))\s*([a-z]?)/i,
        (_, first) => first.toUpperCase()
      ) || 'Transaction'}
    </td><td>•••• {tx.account_last_four}</td><td>{tx.transaction_type}</td><td className={tx.transaction_type === 'Credit' ? 'amount-credit' : 'amount-debit'}>{tx.transaction_type === 'Debit' ? '−' : '+'}{money(tx.amount)}</td></tr>) : <tr><td colSpan={5} className="empty-row">No transaction records available.</td></tr>}</tbody></table></div></section>
    <div className="dashboard-chat"><div><span className="section-label">BANKING ASSISTANT</span><h2>Need help with a service?</h2><p className="muted">Check a ticket, review your balance or prepare a service request. Only you can confirm submission.</p></div><ChatBox key={user.id} customerId={user.id} flow={flow} /></div>
  </>
}

function EmployeeDashboard({ user, requests, emails, reload, notify }) {
  const [busyId, setBusyId] = useState(null)
  const [tab, setTab] = useState('tickets')

  async function updateStatus(request, status) {
    if (!window.confirm(`Update BA-${String(request.id).padStart(4, '0')} to ${status}? This is a simulated banking workflow.`)) return
    setBusyId(request.id)
    try {
      await api(`/api/requests/${request.id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) })
      await reload()
      notify(`Request BA-${String(request.id).padStart(4, '0')} updated to ${status}.`)
    } catch (err) { notify(err.message, true) } finally { setBusyId(null) }
  }

  return <>
    <div className="dashboard-heading"><div><span className="section-label">EMPLOYEE WORKSPACE</span><h1>Hello, {displayName(user)} 👋</h1><p className="muted">Department: <strong>{user.department}</strong></p></div><span className="demo-chip">SIMULATED BANKING</span></div>
    <div className="metric-grid"><div className="metric-card"><span>Department requests</span><strong>{requests.length}</strong><small>Assigned to your team</small></div><div className="metric-card"><span>Open requests</span><strong>{requests.filter(item => !['Completed', 'Rejected'].includes(item.status)).length}</strong><small>Awaiting action</small></div><div className="metric-card"><span>Internal notifications</span><strong>{emails.length}</strong><small>Simulated inbox</small></div></div>
    <section className="panel table-panel"><div className="panel-header"><div><h2>Department operations</h2><p>Review and process assigned service requests.</p></div><button className="secondary small" onClick={reload}>↻ Refresh</button></div>
      <div className="tabs"><button className={tab === 'tickets' ? 'active' : ''} onClick={() => setTab('tickets')}>Service requests ({requests.length})</button><button className={tab === 'emails' ? 'active' : ''} onClick={() => setTab('emails')}>Internal inbox ({emails.length})</button></div>
      {tab === 'tickets' ? <RequestTable requests={requests} showCustomer onChange={updateStatus} busyId={busyId} /> : <div className="email-list">{emails.length ? emails.map(email => <article className="email-item" key={email.id}><div className="email-mark">✉</div><div><div className="email-subject">{systemText(email.subject) || 'Department notification'}</div><div className="email-meta">Department: {email.department} · {dateText(email.created_at)}</div><p>{systemText(email.message)}</p></div><span className="email-demo">NOT SENT</span></article>) : <p className="empty-row">No notifications for this department.</p>}</div>}
    </section><div className="note-box staff-note">All approvals and notifications are simulated. Do not use this prototype for real banking operations.</div>
  </>
}

function PolicyPdfUpload() {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [file, setFile] = useState(null)
  async function upload(event) {
    event.preventDefault()
    const form = event.currentTarget
    if (busy || !file) return
    if (!/\.pdf$/i.test(file.name) || file.size > 5 * 1024 * 1024 || !file.size) {
      setNotice('Select a non-empty PDF up to 5 MB.')
      return
    }
    setBusy(true)
    setNotice('Reading and indexing PDF…')
    try {
      const result = await api('/api/admin/policies/pdf?filename=' + encodeURIComponent(file.name), {
        method: 'POST', body: file, headers: { 'Content-Type': 'application/pdf' }
      })
      setNotice(result.filename + ' is searchable. Indexed ' + result.indexed_pages + ' of ' +
        result.pages + ' pages in ' + result.chunks + ' sections.' +
        (result.indexed_pages < result.pages ? ' Pages without readable text were skipped.' : ''))
      form.reset()
      setFile(null)
    } catch (error) {
      setNotice(error.message)
    } finally {
      setBusy(false)
    }
  }
  return <section className="panel" style={{ marginBottom: '1.5rem' }}>
    <h2>Publish a policy PDF</h2>
    <p className="muted" id="pdf-help">The public chatbot can quote this text and show the filename. Use approved public policies only. No customer records. Selectable text required, up to 5 MB and 100 pages.</p>
    <form onSubmit={upload} style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '1rem', marginTop: '1rem' }}>
      <input type="file" accept=".pdf,application/pdf" aria-label="Policy PDF" aria-describedby="pdf-help"
        disabled={busy} required style={{ maxWidth: '100%' }}
        onChange={event => { setFile(event.target.files[0] || null); setNotice('') }} />
      <button className="primary" type="submit" disabled={busy || !file}>{busy ? 'Publishing…' : 'Publish PDF'}</button>
    </form>
    <p role="status" style={{ overflowWrap: 'anywhere' }}>{notice}</p>
  </section>
}

function AdminDashboard({ user, requests, reload }) {
  const open = requests.filter(item => !['Completed', 'Rejected'].includes(item.status)).length
  const departments = [...new Set(requests.map(item => item.assigned_department))]
  return <>
    <div className="dashboard-heading"><div><span className="section-label">ADMINISTRATION</span><h1>Welcome, {displayName(user)}</h1><p className="muted">Monitor service requests across departments.</p></div><span className="demo-chip">SIMULATED BANKING</span></div>
    <div className="metric-grid"><div className="metric-card"><span>All requests</span><strong>{requests.length}</strong><small>Across departments</small></div><div className="metric-card"><span>Open requests</span><strong>{open}</strong><small>Awaiting resolution</small></div><div className="metric-card"><span>Active departments</span><strong>{departments.length}</strong><small>Departments with requests</small></div></div>
    <PolicyPdfUpload />
    <section className="panel table-panel"><div className="panel-header"><div><h2>All service requests</h2><p>Read-only oversight. Department staff handle verification and status updates.</p></div><button className="secondary small" onClick={reload}>↻ Refresh</button></div><RequestTable requests={requests} showCustomer /></section>
  </>
}

export default function App() {
  const [page, setPage] = useState('home')
  // Start each portal at the top even when opened from a scrolled home page.
  useEffect(() => { window.scrollTo(0, 0) }, [page])
  const [user, setUser] = useState(null)
  const [requests, setRequests] = useState([])
  const [emails, setEmails] = useState([])
  const [accounts, setAccounts] = useState([])
  const [transactions, setTransactions] = useState([])
  const [overviewError, setOverviewError] = useState('')
  const [toast, setToast] = useState(null)
  const [loading, setLoading] = useState(true)

  function notify(message, error = false) { setToast({ message, error }) }

  async function reload(forUser = user) {
    if (!forUser) return
    const data = await api('/api/requests')
    setRequests(data.requests)
    if (forUser.role === 'customer') {
      try {
        const overview = await api('/api/customer/overview')
        setAccounts(overview.accounts)
        setTransactions(overview.transactions)
        setOverviewError('')
      } catch (err) {
        setAccounts([])
        setTransactions([])
        setOverviewError(err.message)
      }
      setEmails([])
    } else if (forUser.role === 'employee') {
      const inbox = await api('/api/outbox')
      setEmails(inbox.emails)
      setAccounts([])
      setTransactions([])
    } else {
      setEmails([])
      setAccounts([])
      setTransactions([])
    }
  }

  useEffect(() => {
    api('/api/me')
      .then(async result => { setUser(result.user); setPage('dashboard'); await reload(result.user) })
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [])

  async function login(credentials) {
    const result = await api('/api/login', { method: 'POST', body: JSON.stringify(credentials) })
    setUser(result.user)
    setPage('dashboard')
    try { await reload(result.user) } catch (err) { notify(err.message, true) }
  }

  async function logout() {
    try { await api('/api/logout', { method: 'POST' }) } catch (err) { notify('Sign out failed. Please try again.', true); return }
    setUser(null)
    setRequests([])
    setEmails([])
    setAccounts([])
    setTransactions([])
    setPage('home')
  }

  return <div className="app-shell">
    <header className="site-header" data-page={!user ? page : 'dashboard'}><div className="header-inner">
      <Brand onHome={() => { if (!user) setPage('home') }} />
      <nav aria-label="Account navigation">
        {user ? <>
          <span className="nav-role">{user.role === 'employee' ? user.department : user.role === 'admin' ? 'Administrator' : 'Customer account'}</span>
          <button className="nav-outline" type="button" onClick={logout}>Sign out ↗</button>
        </> : page === 'home' ? <>
          <button className="nav-link" type="button" onClick={() => window.scrollTo(0, 0)}>Home</button>
          <button className="nav-outline" type="button" onClick={() => setPage('customer')}>Customer login</button>
          <button className="nav-solid" type="button" onClick={() => setPage('employee')}>Staff login</button>
          <button className="nav-outline" type="button" onClick={() => setPage('admin')}>Admin login</button>
        </> : <button className="nav-outline" type="button" onClick={() => setPage('home')}>← Back to home</button>}
      </nav>
    </div></header>
    {loading ? <main className="loading-state">Loading BankAssist AI…</main> : user ? <main className="dashboard-container">
      {user.role === 'customer' ? <CustomerDashboard user={user} requests={requests} accounts={accounts} transactions={transactions} overviewError={overviewError} reload={() => reload(user).catch(err => notify(err.message, true))} notify={notify} /> : user.role === 'employee' ? <EmployeeDashboard user={user} requests={requests} emails={emails} reload={() => reload(user).catch(err => notify(err.message, true))} notify={notify} /> : <AdminDashboard user={user} requests={requests} reload={() => reload(user).catch(err => notify(err.message, true))} />}
    </main> : page === 'home' ? <Home onLogin={setPage} /> : <Login key={page} portal={page} onLogin={login} />}
    <footer className="footer">
      <div><strong>◈ BankAssist AI</strong><span>Educational simulation · Fictional records · No real banking transactions</span></div>
      <span>PDC Project · React + FastAPI + PostgreSQL</span>
    </footer>
    {toast && <div className={`toast ${toast.error ? 'toast-error' : ''}`} role="status"><span>{toast.message}</span><button aria-label="Dismiss notification" onClick={() => setToast(null)}>×</button></div>}
  </div>
}
