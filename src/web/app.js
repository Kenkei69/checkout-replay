const els = {
  summary: document.getElementById('summary'),
  original: document.getElementById('original-panel'),
  comparison: document.getElementById('comparison-panel'),
  recordingMeta: document.getElementById('recording-meta'),
  exportPath: document.getElementById('export-path'),
  exportCommand: document.getElementById('export-command'),
  buggyCommand: document.getElementById('buggy-command'),
  forkForm: document.getElementById('fork-form'),
  delay: document.getElementById('delay'),
  forkButton: document.getElementById('fork-button'),
  forkError: document.getElementById('fork-error'),
  fixedButton: document.getElementById('fixed-button'),
  fixedError: document.getElementById('fixed-error'),
}

let state = null

boot()

async function boot() {
  try {
    const response = await fetch('/api/state')
    const payload = await response.json()
    if (!response.ok) throw new Error(payload.error ?? `request failed (${response.status})`)
    state = payload
    renderAll()
  } catch (error) {
    els.summary.innerHTML = `<p class="error">Could not load the demo: ${escapeHtml(message(error))}</p>`
  }
}

function renderAll() {
  els.recordingMeta.textContent = `recording · ${state.recording.path}`
  els.exportPath.textContent = state.export.path
  els.exportCommand.textContent = state.export.command
  els.buggyCommand.textContent = state.export.buggyCommand
  renderSummary()
  renderOriginal()
  renderComparison()
}

function renderSummary() {
  const original = state.original
  const latest = state.latest

  els.summary.innerHTML =
    [
      stat('Persisted orders', original.orderCount, 'original · duplicate'),
      stat('Simulated charges', original.chargeCount, 'original · per attempt'),
      stat('Provider calls', original.providerCalls, `${original.attempts.length} attempts`),
      stat('Latest orders', latest.actual.orderCount, `latest · ${latest.kind}`),
      stat('Latest charges', latest.actual.chargeCount, latest.actual.orderCount === 1 ? 'one order' : 'duplicate'),
    ].join('') +
    `<article class="stat wide"><span>Latest comparison</span><strong>${escapeHtml(latest.label)}</strong><small>${
      latest.firstDifference ? escapeHtml(latest.firstDifference.path) : 'no difference'
    }</small></article>`
}

function stat(label, value, note) {
  return `<article class="stat"><span>${escapeHtml(label)}</span><strong>${value}</strong><small>${escapeHtml(note)}</small></article>`
}

function renderOriginal() {
  const run = state.original

  els.original.innerHTML = `
    <div class="panel-head">
      <div><p class="eyebrow">Pinned original</p><h2>Duplicate recording</h2></div>
      <span class="trace-id">${escapeHtml(run.traceId)}</span>
    </div>
    <div class="counts">
      ${count('Persisted orders', run.orderCount, 'green')}
      ${count('Simulated charges', run.chargeCount, 'blue')}
      ${count('Provider calls', run.providerCalls, '')}
      ${count('Attempts', run.attempts.length, '')}
    </div>
    <h3>Checkout timeline</h3>
    ${timeline(run.events)}
    <h3>Provider responses</h3>
    ${callsTable(run)}
    <h3>Persisted orders</h3>
    ${ordersTable(run)}
    <h3>Attempts</h3>
    ${attemptsTable(run)}
  `
}

function renderComparison() {
  const comparison = state.latest
  const highlight = comparison.firstDifference?.eventIndex ?? -1

  els.comparison.innerHTML = `
    <div class="panel-head">
      <div><p class="eyebrow">Latest comparison</p><h2>${escapeHtml(comparison.label)}</h2></div>
      <span class="kind kind-${comparison.kind}">${comparison.kind}</span>
    </div>
    <div class="compare-counts">
      <div class="compare-a">
        <span>A · original</span>
        <strong>${comparison.expected.orderCount} orders</strong>
        <em>${comparison.expected.chargeCount} charges</em>
      </div>
      <div class="compare-b">
        <span>B · latest</span>
        <strong>${comparison.actual.orderCount} orders</strong>
        <em>${comparison.actual.chargeCount} charges</em>
      </div>
    </div>
    ${differenceCard(comparison)}
    <h3>Aligned timeline</h3>
    ${alignedTimeline(comparison, highlight)}
    <div class="write-columns">
      <div><h3>A · original order writes</h3>${writeList(comparison.expected)}</div>
      <div><h3>B · latest order writes</h3>${writeList(comparison.actual)}</div>
    </div>
    <h3>B · persisted orders</h3>
    ${ordersTable(comparison.actual)}
  `
}

function differenceCard(comparison) {
  if (!comparison.firstDifference) {
    return `<div class="difference match"><p class="eyebrow">No timeline differences</p><p class="difference-text">The two runs match event for event.</p></div>`
  }
  return `<div class="difference"><p class="eyebrow">First difference · ${escapeHtml(
    comparison.firstDifference.path,
  )}</p><p class="difference-text">${escapeHtml(comparison.firstDifference.text)}</p></div>`
}

function count(label, value, tone) {
  return `<div class="count ${tone}"><span>${escapeHtml(label)}</span><strong>${value}</strong></div>`
}

function timeline(events) {
  if (!events.length) return '<p class="muted">No events.</p>'
  return `<ol class="timeline">${events
    .map(
      (event) => `<li class="event phase-${event.phase}">
        <span class="time">${event.atMs}ms</span>
        <span class="chip">${event.phase}</span>
        <span class="detail">${escapeHtml(event.detail)}</span>
      </li>`,
    )
    .join('')}</ol>`
}

function alignedTimeline(comparison, highlight) {
  const a = comparison.expected.events
  const b = comparison.actual.events
  const rows = Math.max(a.length, b.length)

  let html =
    '<div class="aligned"><div class="aligned-row head"><span></span><span>A · original</span><span>B · latest</span></div>'
  for (let index = 0; index < rows; index += 1) {
    html += `<div class="aligned-row${index === highlight ? ' first-difference' : ''}">`
    html += `<span class="aligned-index">${index + 1}</span>`
    html += alignedCell(a[index])
    html += alignedCell(b[index])
    html += '</div>'
  }
  return `${html}</div>`
}

function alignedCell(event) {
  if (!event) return '<div class="aligned-cell empty">no event</div>'
  return `<div class="aligned-cell phase-${event.phase}">
    <span class="time">${event.atMs}ms</span>
    <span class="chip">${event.phase}</span>
    <span class="detail">${escapeHtml(event.detail)}</span>
  </div>`
}

function callsTable(run) {
  if (!run.calls.length) return '<p class="muted">No provider calls.</p>'
  return `<table><thead><tr><th>Attempt</th><th>Delay</th><th>Requested</th><th>Charged</th><th>Reference</th></tr></thead><tbody>${run.calls
    .map(
      (call) => `<tr>
        <td>${call.attemptNumber}</td>
        <td>${call.delayMs}ms</td>
        <td>${call.requestedAtMs}ms</td>
        <td>${call.chargedAtMs === null ? '—' : `${call.chargedAtMs}ms`}</td>
        <td class="mono">${escapeHtml(call.reference ?? '—')}</td>
      </tr>`,
    )
    .join('')}</tbody></table>`
}

function ordersTable(run) {
  if (!run.orders.length) return '<p class="muted">No persisted orders.</p>'
  return `<table><thead><tr><th>Order</th><th>Attempt</th><th>Charge</th><th>Created</th></tr></thead><tbody>${run.orders
    .map(
      (order) => `<tr>
        <td class="mono">${escapeHtml(order.orderId)}</td>
        <td>${order.attemptNumber}</td>
        <td class="mono">${escapeHtml(order.chargeReference)}</td>
        <td>${order.createdAtMs}ms</td>
      </tr>`,
    )
    .join('')}</tbody></table>`
}

function attemptsTable(run) {
  if (!run.attempts.length) return '<p class="muted">No attempts.</p>'
  return `<table><thead><tr><th>Attempt</th><th>Outcome</th><th>Client timeout</th><th>Payment</th><th>Window</th></tr></thead><tbody>${run.attempts
    .map(
      (attempt) => `<tr>
        <td>#${attempt.attemptNumber}</td>
        <td>${escapeHtml(attempt.outcome)}</td>
        <td>${attempt.clientTimedOut ? 'yes' : 'no'}</td>
        <td class="mono">${escapeHtml(attempt.paymentReference ?? '—')}</td>
        <td>${attempt.startedAtMs}..${attempt.finishedAtMs ?? '?'}ms</td>
      </tr>`,
    )
    .join('')}</tbody></table>`
}

function writeList(run) {
  if (!run.orderWrites.length) return '<p class="muted">No order writes.</p>'
  return `<ul class="write-list">${run.orderWrites
    .map(
      (write) =>
        `<li>${write.atMs}ms ${escapeHtml(write.action)} ${escapeHtml(write.orderId)}${
          write.attemptNumber === null ? '' : ` · attempt ${write.attemptNumber}`
        }</li>`,
    )
    .join('')}</ul>`
}

els.forkForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  hideError(els.forkError)

  const raw = els.delay.value.trim()
  if (!/^\d+$/.test(raw)) {
    showError(els.forkError, 'Enter a whole number of milliseconds (0 or more).')
    return
  }

  const delayMs = Number(raw)
  if (!Number.isSafeInteger(delayMs) || delayMs > 600000) {
    showError(els.forkError, 'Enter a delay between 0 and 600000 milliseconds.')
    return
  }

  await runAction('/api/fork', { delayMs }, els.forkButton, 'Forking…', els.forkError)
})

els.fixedButton.addEventListener('click', () => {
  runAction('/api/fixed', {}, els.fixedButton, 'Replaying…', els.fixedError)
})

async function runAction(url, body, button, busyLabel, errorEl) {
  const previous = button.textContent
  button.disabled = true
  button.textContent = busyLabel
  hideError(errorEl)

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(payload.error ?? `request failed (${response.status})`)

    state.latest = payload.comparison
    renderSummary()
    renderComparison()
    els.comparison.scrollIntoView({ behavior: 'smooth', block: 'start' })
  } catch (error) {
    showError(errorEl, message(error))
  } finally {
    button.disabled = false
    button.textContent = previous
  }
}

function showError(element, text) {
  element.textContent = text
  element.hidden = false
}

function hideError(element) {
  element.textContent = ''
  element.hidden = true
}

function message(error) {
  return error instanceof Error ? error.message : String(error)
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]
  })
}
