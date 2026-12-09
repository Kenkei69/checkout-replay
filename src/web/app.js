const els = {
  status: document.getElementById('status'),
  progress: document.getElementById('progress'),
  recordingMeta: document.getElementById('recording-meta'),
  original: document.getElementById('original-panel'),
  comparison: document.getElementById('comparison-panel'),
  forkForm: document.getElementById('fork-form'),
  delay: document.getElementById('delay'),
  forkButton: document.getElementById('fork-button'),
  forkError: document.getElementById('fork-error'),
  fixedButton: document.getElementById('fixed-button'),
  fixedError: document.getElementById('fixed-error'),
  exportPath: document.getElementById('export-path'),
  exportCommand: document.getElementById('export-command'),
  buggyCommand: document.getElementById('buggy-command'),
}

const PHASE_LABEL = {
  timeout: 'Timeout',
  retry: 'Retry',
  provider: 'Provider',
  order: 'Order',
  reuse: 'Reuse',
  attempt: 'Attempt',
  checkout: 'Checkout',
  other: 'Event',
}

const BADGE = {
  baseline: { text: 'baseline', className: 'badge-baseline' },
  fork: { text: 'timing fork', className: 'badge-fork' },
  fixed: { text: 'fixed handler', className: 'badge-fixed' },
}

const MAX_DELAY_MS = 600000

let state = null
let pending = 0

boot()

async function boot() {
  announce('Loading the pinned recording…')

  try {
    const response = await fetch('/api/state', { headers: { accept: 'application/json' } })
    const payload = await readJson(response)
    if (!response.ok) throw new Error(payload.error || `the demo returned HTTP ${response.status}`)
    state = payload
    renderAll()
  } catch (error) {
    renderFailure(error)
  }
}

function renderAll() {
  els.recordingMeta.textContent = `recording · ${state.recording.path}`
  els.exportPath.textContent = state.export.path
  els.exportCommand.textContent = state.export.command
  els.buggyCommand.textContent = state.export.buggyCommand

  renderOriginal()
  renderComparison()
  announce(
    `Pinned recording loaded: ${state.original.orderCount} persisted orders, ${state.original.chargeCount} simulated charges.`,
  )
}

function renderOriginal() {
  const run = state.original
  const diffIndex = state.latest?.firstDifference?.eventIndex ?? -1

  els.original.removeAttribute('aria-busy')
  els.original.innerHTML = `
    <div class="panel-head">
      <div>
        <p class="eyebrow">A &middot; pinned</p>
        <h2>Original recording</h2>
      </div>
      <span class="badge badge-bug">buggy handler</span>
    </div>
    ${metrics(run)}
    <p class="verdict verdict-bug">Both attempts succeeded, so both wrote an order row for one checkout ID. That is the
      duplicate.</p>
    <h3 class="sub">Checkout timeline</h3>
    ${timeline(run, diffIndex, 0)}
    ${drawers(run)}
  `
}

function renderComparison(focus = false) {
  const comparison = state.latest
  const run = comparison.actual
  const diffIndex = comparison.firstDifference?.eventIndex ?? -1
  const remaining = Math.max(0, comparison.expected.events.length - run.events.length)
  const badge = BADGE[comparison.kind] ?? BADGE.baseline

  els.comparison.removeAttribute('aria-busy')
  els.comparison.innerHTML = `
    <div class="panel-head">
      <div>
        <p class="eyebrow">B &middot; latest run</p>
        <h2 id="latest-title" tabindex="-1">${escapeHtml(comparison.label)}</h2>
      </div>
      <span class="badge ${badge.className}">${badge.text}</span>
    </div>
    ${metrics(run)}
    ${differenceCard(comparison)}
    <h3 class="sub">Checkout timeline</h3>
    ${timeline(run, diffIndex, remaining)}
    <p class="verdict ${comparison.kind === 'baseline' ? '' : `verdict-${comparison.kind}`}">${escapeHtml(
      verdictFor(comparison),
    )}</p>
    ${drawers(run)}
  `

  if (focus) document.getElementById('latest-title')?.focus()
}

function verdictFor(comparison) {
  if (comparison.kind === 'fork') {
    return 'The provider answered before the client deadline, so the checkout settled on attempt 1: one order, one charge, no retry.'
  }
  if (comparison.kind === 'fixed') {
    return 'Only one order row exists, and the late attempt reused it. Both attempts still recorded a simulated charge, because payment idempotency is out of scope.'
  }
  return 'No run yet. This panel compares the pinned original with itself. Fork the timing or replay the fix to add a second run.'
}

function metrics(run) {
  const retries = Math.max(0, run.attempts.length - 1)
  const retryLabel = retries === 0 ? 'no retry' : retries === 1 ? '1 retry' : `${retries} retries`

  return `<dl class="metrics">
    <div class="metric metric-order"><dt>Orders persisted</dt><dd>${run.orderCount}</dd><em>SQLite rows</em></div>
    <div class="metric metric-charge"><dt>Simulated charges</dt><dd>${run.chargeCount}</dd><em>provider records</em></div>
    <div class="metric"><dt>Attempts</dt><dd>${run.attempts.length}</dd><em>${retryLabel}</em></div>
  </dl>`
}

function differenceCard(comparison) {
  const difference = comparison.firstDifference

  if (!difference) {
    return `<div class="difference match">
      <p class="eyebrow">No timeline difference</p>
      <p class="difference-note">The two runs match event for event. Run a fork or the fix to see where they separate.</p>
    </div>`
  }

  const index = difference.eventIndex
  const expected = comparison.expected.events[index]
  const actual = comparison.actual.events[index]

  if (!expected || !actual) {
    return `<div class="difference">
      <p class="eyebrow">First difference</p>
      <p class="difference-note">${escapeHtml(String(difference.text ?? ''))}</p>
    </div>`
  }

  return `<div class="difference">
    <p class="eyebrow">First difference &middot; event ${index + 1} of ${Math.max(
      comparison.expected.events.length,
      comparison.actual.events.length,
    )}</p>
    <div class="diff-pair">
      <div class="diff-side">
        <span class="diff-label">A &middot; original</span>
        <span class="diff-time">${expected.atMs} ms &middot; ${escapeHtml(PHASE_LABEL[expected.phase] ?? expected.phase)}</span>
        <p>${escapeHtml(pretty(expected.detail, comparison.expected))}</p>
      </div>
      <div class="diff-side">
        <span class="diff-label">B &middot; latest</span>
        <span class="diff-time">${actual.atMs} ms &middot; ${escapeHtml(PHASE_LABEL[actual.phase] ?? actual.phase)}</span>
        <p>${escapeHtml(pretty(actual.detail, comparison.actual))}</p>
      </div>
    </div>
  </div>`
}

function timeline(run, highlightIndex, remaining) {
  const events = Array.isArray(run.events) ? run.events : []
  if (events.length === 0) return '<p class="muted">This run recorded no events.</p>'

  const rows = events.map((event, index) => {
    const flagged = index === highlightIndex
    return `<li class="event phase-${event.phase}${flagged ? ' divergent' : ''}">
      <span class="time">${event.atMs}<span class="unit">ms</span></span>
      <span class="kind">${escapeHtml(PHASE_LABEL[event.phase] ?? event.phase)}</span>
      <span class="detail">${escapeHtml(pretty(event.detail, run))}${
        flagged ? '<span class="flag">first difference</span>' : ''
      }</span>
    </li>`
  })

  if (remaining > 0) {
    rows.push(`<li class="cut">A keeps going here: ${remaining} more event${remaining === 1 ? '' : 's'}.</li>`)
  }

  return `<ol class="timeline">${rows.join('')}</ol>`
}

function drawers(run) {
  return `
    <details class="drawer">
      <summary>Provider calls</summary>
      <div class="drawer-body">
        <p class="note">Simulated charges. Every attempt that reached the provider gets its own record.</p>
        ${callsTable(run)}
      </div>
    </details>
    <details class="drawer">
      <summary>Raw identifiers</summary>
      <div class="drawer-body">
        <p class="note">Full values for this run. The timeline shows short labels in their place.</p>
        ${idsTable(run)}
      </div>
    </details>
    <details class="drawer">
      <summary>Database rows and order writes</summary>
      <div class="drawer-body">
        <p class="note">Read back from this run's own SQLite file.</p>
        ${ordersTable(run)}
        ${chargesTable(run)}
        ${attemptsTable(run)}
        ${writesTable(run)}
      </div>
    </details>`
}

function table(caption, head, rows) {
  if (rows.length === 0) return `<p class="muted">${escapeHtml(caption)}: none.</p>`

  return `<div class="table-wrap"><table><caption>${escapeHtml(caption)}</caption><thead><tr>${head
    .map((cell) => `<th scope="col">${escapeHtml(cell)}</th>`)
    .join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`
}

function callsTable(run) {
  const calls = Array.isArray(run.calls) ? run.calls : []
  return table(
    'Simulated charges (provider)',
    ['Attempt', 'Delay', 'Requested', 'Charged', 'Reference'],
    calls.map(
      (call) => `<tr>
        <td>${call.attemptNumber}</td>
        <td class="mono">${call.delayMs} ms</td>
        <td class="mono">${call.requestedAtMs} ms</td>
        <td class="mono">${call.chargedAtMs === null ? '—' : `${call.chargedAtMs} ms`}</td>
        <td class="mono">${escapeHtml(call.reference ?? '—')}</td>
      </tr>`,
    ),
  )
}

function idsTable(run) {
  const rows = [`<tr><td>Checkout</td><td class="mono">${escapeHtml(run.checkoutId ?? '—')}</td></tr>`]

  ;(run.orders ?? []).forEach((order, index) => {
    rows.push(`<tr><td>Order ${index + 1}</td><td class="mono">${escapeHtml(order.orderId)}</td></tr>`)
  })
  ;(run.charges ?? []).forEach((charge, index) => {
    rows.push(
      `<tr><td>Charge ${index + 1}</td><td class="mono">${escapeHtml(charge.chargeId)} &middot; ${escapeHtml(
        charge.reference,
      )}</td></tr>`,
    )
  })

  return table('Identifiers', ['Record', 'Value'], rows)
}

function ordersTable(run) {
  const orders = Array.isArray(run.orders) ? run.orders : []
  return table(
    'Persisted orders (SQLite)',
    ['Order', 'Attempt', 'Charge', 'Status', 'Created'],
    orders.map(
      (order, index) => `<tr>
        <td>Order ${index + 1} <span class="mono">${escapeHtml(order.orderId)}</span></td>
        <td>${order.attemptNumber}</td>
        <td class="mono">${escapeHtml(order.chargeReference)}</td>
        <td>${escapeHtml(order.status)}</td>
        <td class="mono">${order.createdAtMs} ms</td>
      </tr>`,
    ),
  )
}

function chargesTable(run) {
  const charges = Array.isArray(run.charges) ? run.charges : []
  return table(
    'Simulated charges (provider)',
    ['Charge', 'Attempt', 'Amount', 'Recorded', 'Reference'],
    charges.map(
      (charge, index) => `<tr>
        <td>Charge ${index + 1}</td>
        <td>${charge.attemptNumber}</td>
        <td class="mono">${charge.amount}</td>
        <td class="mono">${charge.chargedAtMs} ms</td>
        <td class="mono">${escapeHtml(charge.reference)}</td>
      </tr>`,
    ),
  )
}

function attemptsTable(run) {
  const attempts = Array.isArray(run.attempts) ? run.attempts : []
  return table(
    'Attempts',
    ['Attempt', 'Outcome', 'Client timeout', 'Payment', 'Window'],
    attempts.map(
      (attempt) => `<tr>
        <td>#${attempt.attemptNumber}</td>
        <td>${escapeHtml(attempt.outcome)}</td>
        <td>${attempt.clientTimedOut ? 'yes' : 'no'}</td>
        <td class="mono">${escapeHtml(attempt.paymentReference ?? '—')}</td>
        <td class="mono">${attempt.startedAtMs}..${attempt.finishedAtMs ?? '?'} ms</td>
      </tr>`,
    ),
  )
}

function writesTable(run) {
  const writes = Array.isArray(run.orderWrites) ? run.orderWrites : []
  return table(
    'Order writes',
    ['At', 'Table', 'Action', 'Key'],
    writes.map(
      (write) => `<tr>
        <td class="mono">${write.atMs} ms</td>
        <td class="mono">orders</td>
        <td>${escapeHtml(write.action)}</td>
        <td class="mono">${escapeHtml(write.orderId)}${
          write.attemptNumber === null ? '' : ` · attempt ${write.attemptNumber}`
        }</td>
      </tr>`,
    ),
  )
}

/**
 * Generated IDs and payment references stay out of the main timeline; the
 * drawers show the full values.
 */
function pretty(text, run) {
  let output = String(text ?? '')
  for (const [raw, label] of tokensFor(run)) {
    if (raw) output = output.split(raw).join(label)
  }
  return output
}

function tokensFor(run) {
  const tokens = []
  if (run.checkoutId) tokens.push([run.checkoutId, 'chk_…'])

  ;(run.orders ?? []).forEach((order, index) => {
    tokens.push([order.orderId, `order ${index + 1}`])
  })
  ;(run.charges ?? []).forEach((charge, index) => {
    if (charge.reference) tokens.push([charge.reference, `charge ${index + 1}`])
  })

  return tokens.sort((left, right) => right[0].length - left[0].length)
}

els.forkForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  hideError(els.forkError)

  const raw = els.delay.value.trim()
  if (!/^\d+$/.test(raw)) {
    showError(els.forkError, 'Enter a whole number of milliseconds, 0 or more.')
    els.delay.focus()
    return
  }

  const delayMs = Number(raw)
  if (!Number.isSafeInteger(delayMs) || delayMs > MAX_DELAY_MS) {
    showError(els.forkError, `Enter a delay between 0 and ${MAX_DELAY_MS} milliseconds.`)
    els.delay.focus()
    return
  }

  await runAction({
    url: '/api/fork',
    body: { delayMs },
    button: els.forkButton,
    errorEl: els.forkError,
    busyLabel: 'Forking…',
    doneLabel: `Fork ready: first response after ${delayMs} ms`,
  })
})

els.fixedButton.addEventListener('click', () => {
  runAction({
    url: '/api/fixed',
    body: {},
    button: els.fixedButton,
    errorEl: els.fixedError,
    busyLabel: 'Replaying…',
    doneLabel: 'Fixed handler replay ready',
  })
})

async function runAction({ url, body, button, errorEl, busyLabel, doneLabel }) {
  if (!state) return

  hideError(errorEl)
  setBusy(button, true, busyLabel)
  els.comparison.setAttribute('aria-busy', 'true')
  announce(`${busyLabel} Running the replay engine.`)

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const payload = await readJson(response)
    if (!response.ok) throw new Error(payload.error || `the request failed with HTTP ${response.status}`)

    state.latest = payload.comparison
    renderComparison(true)
    renderOriginal()

    const actual = payload.comparison.actual
    announce(
      `${doneLabel}. ${actual.orderCount} persisted order${actual.orderCount === 1 ? '' : 's'}, ${
        actual.chargeCount
      } simulated charge${actual.chargeCount === 1 ? '' : 's'}.`,
    )
  } catch (error) {
    els.comparison.removeAttribute('aria-busy')
    showError(errorEl, message(error))
    announce(`The run failed: ${message(error)}`)
  } finally {
    setBusy(button, false)
  }
}

function setBusy(button, busy, label) {
  if (busy) {
    pending += 1
    button.dataset.idleLabel = button.textContent
    button.textContent = label
    button.disabled = true
    button.setAttribute('aria-busy', 'true')
  } else {
    pending = Math.max(0, pending - 1)
    button.textContent = button.dataset.idleLabel || button.textContent
    button.disabled = false
    button.removeAttribute('aria-busy')
  }

  els.progress.hidden = pending === 0
}

function renderFailure(error) {
  const text = message(error)
  const html = `
    <div class="panel-head">
      <div>
        <p class="eyebrow">Could not load</p>
        <h2>The demo did not answer</h2>
      </div>
    </div>
    <p class="alert" role="alert">${escapeHtml(text)}</p>
    <p class="hint">Check that the demo server is still running, then try again.</p>
    <button class="btn btn-primary" type="button" id="retry-button">Try again</button>
  `

  for (const panel of [els.original, els.comparison]) {
    panel.removeAttribute('aria-busy')
    panel.innerHTML = html
  }

  document.getElementById('retry-button')?.addEventListener('click', () => window.location.reload())
  els.recordingMeta.textContent = 'recording · unavailable'
  announce(`Could not load the demo: ${text}`)
}

async function readJson(response) {
  return response.json().catch(() => ({}))
}

function showError(element, text) {
  element.textContent = text
  element.hidden = false
}

function hideError(element) {
  element.textContent = ''
  element.hidden = true
}

function announce(text) {
  if (els.status) els.status.textContent = text
}

function message(error) {
  return error instanceof Error ? error.message : String(error)
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]
  })
}
