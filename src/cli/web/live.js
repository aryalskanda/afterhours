// What the page knows, kept up to date, and having things done. The daemon sends a line for every
// change (/web/live), and carries out one request at a time (/web/ask): the same requests, answered by
// the same router, as from the Afterhours app.

const state = {
  /** How things stand on this computer; null until the first news. */
  snapshot: null,
  /** new, on, lost (it doesn't answer), later (too many pages open) or expired. */
  link: 'new',
  /** When it last answered, to tell a restart from being gone. */
  heard: Date.now(),
  /** What the checks came to: { level, title }. */
  checks: null,
  /** What the tasks at work are doing: the last steps of each, by task. */
  steps: {},
}

const pause = ms => new Promise(done => setTimeout(done, ms))
const { version, store } = document.body.dataset
const given = document.body.dataset.key ?? ''

// Kept by the browser for this address only, so a page opened later has it too.
document.body.removeAttribute('data-key')
try {
  if (given) localStorage.setItem(store, given)
} catch {
  // Not allowed here: this page works, and the next needs its own `cq web`.
}

/** Another page may have been opened since, with a newer key: that one goes with the cookie the browser has now. */
function pageKey() {
  try {
    return localStorage.getItem(store) ?? given
  } catch {
    return given
  }
}

async function post(path, body, signal) {
  const send = () =>
    fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cq-page': pageKey() },
      body: JSON.stringify(body),
      // The page gives nobody its address, and has to say to Afterhours that it's the one asking.
      referrerPolicy: 'same-origin',
      signal,
    })
  const res = await send()
  if (res.status !== 401) return res
  // Right after another `cq web`, the browser has the new cookie a moment before the new key.
  await pause(1000)
  return send()
}

/** Has something done. While Afterhours restarts it tries again: the same request is only carried out once. */
async function ask(type, body = {}) {
  const request = { type, id: crypto.randomUUID(), ...body }
  for (let tries = 1; ; tries++) {
    try {
      const res = await post('/web/ask', request)
      if (res.status === 401) {
        state.link = 'expired'
        render()
        return { ok: false, error: 'This page can’t do that any more: open it again with cq web.' }
      }
      return await res.json()
    } catch {
      if (tries === 5) return { ok: false, error: 'Afterhours doesn’t answer, so that wasn’t done.' }
      await pause(700)
    }
  }
}

/** Goes on hearing news for as long as the page is open. */
async function live() {
  for (;;) {
    const quit = new AbortController()
    let last = Date.now()
    // It says something every 15 seconds, if only that it's there.
    const watch = setInterval(() => Date.now() - last > 40_000 && quit.abort(), 5000)
    try {
      const res = await post('/web/live', { hidden: document.hidden }, quit.signal)
      if (res.status === 401) {
        state.link = 'expired'
        return render()
      }
      if (!res.ok) throw new Error(`answered ${res.status}`)
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
      let rest = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        last = state.heard = Date.now()
        const lines = (rest + value).split('\n')
        rest = lines.pop()
        for (const line of lines) if (line) hear(JSON.parse(line))
      }
      if (state.link === 'later') await lookedAt()
    } catch {
      // Restarting takes it a moment: only then is it worth a word.
      if (state.link !== 'new' && Date.now() - state.heard > 3000) state.link = 'lost'
      render()
      await pause(1000)
    } finally {
      clearInterval(watch)
    }
  }
}

/** Until you come back to this page. */
function lookedAt() {
  render()
  return new Promise(done => {
    for (const what of ['focus', 'pointerdown', 'keydown']) addEventListener(what, done, { once: true })
  })
}

function hear(message) {
  if (message.type === 'later') state.link = 'later'
  else if (message.type === 'snapshot') take(message)
  else if (message.type === 'state' && state.snapshot) {
    const before = signature()
    Object.assign(state.snapshot, { ...message, type: 'snapshot' })
    // It says nothing of requests and finished tasks: those come with a whole snapshot.
    if (signature() !== before) refresh()
    else if (refreshing) stale = true
  } else if (message.type === 'event') refresh()
  else if (message.type === 'activity') {
    const steps = (state.steps[message.job] ??= [])
    if (message.phase === 'end' && steps.at(-1)?.phase === 'start') steps.pop()
    steps.push(message)
    steps.splice(0, steps.length - 12)
  }
  render()
}

const signature = () => [...running(state.snapshot), ...state.snapshot.queued].map(j => `${j.id} ${j.status} ${j.phase}`).join()

function take(snapshot) {
  // Another version of Afterhours has another page.
  if (snapshot.machine.version !== version && sessionStorage.getItem('cq-reloaded') !== snapshot.machine.version) {
    sessionStorage.setItem('cq-reloaded', snapshot.machine.version)
    return location.reload()
  }
  state.snapshot = snapshot
  state.link = 'on'
  for (const id of Object.keys(state.steps)) if (!running(snapshot).some(j => j.id === Number(id))) delete state.steps[id]
  dispatchEvent(new Event('taken'))
}

let refreshing = false, stale = false

/** Asks how things stand, once for changes that come together. */
async function refresh() {
  stale = true
  if (refreshing) return
  refreshing = true
  while (stale) {
    await pause(100)
    stale = false
    const result = await ask('snapshot')
    // Something changed while it answered: what it says may be from before that.
    if (result.ok && !stale) take(result.data)
  }
  refreshing = false
  render()
}

// --- buttons ----------------------------------------------------------------------------------------

/** The buttons whose work isn't done yet. */
const busy = new Set()
/** The one that asks for a second press, and since when. */
let sure = { key: '', at: 0 }

/**
 * A button that has something done, once at a time. While it's at it, it keeps the focus: only
 * `disabled` would take it away. `o.sure`: it can't be undone, so it asks, and does it at the second
 * press. `o.kind`: main (the usual thing to do) or gone (red).
 */
function button(label, key, work, o = {}) {
  const asks = o.sure && sure.key === key
  const press = async () => {
    if (busy.has(key)) return
    // A double click isn't a second thought.
    if (o.sure && !asks) return askSure(key)
    if (o.sure && Date.now() - sure.at < 400) return
    sure = { key: '', at: 0 }
    busy.add(key)
    render()
    try {
      await work()
    } finally {
      busy.delete(key)
      refresh()
      render()
    }
  }
  return h(`button${asks ? '.sure' : ''}${o.kind && !asks ? `.${o.kind}` : ''}`, { type: 'button', disabled: o.disabled, 'aria-disabled': busy.has(key) ? 'true' : null, title: o.title, 'aria-label': asks ? null : o.name, 'data-key': `b-${key}`, onclick: press }, asks ? o.sure : label)
}

function askSure(key) {
  const mine = (sure = { key, at: Date.now() })
  setTimeout(() => {
    if (sure === mine) sure = { key: '', at: 0 }
    render()
  }, 5000)
  render()
}

/** Has it done and says what came of it. `undo`: what takes it back, offered with the answer. */
async function tell(type, body, o = {}) {
  const result = await ask(type, body)
  toast(result.ok ? (o.said ?? result.text) : result.error, { bad: !result.ok, undo: result.ok ? o.undo?.(result) : null })
  return result
}

let toasting = 0

function toast(text, o = {}) {
  if (!text) return
  // The emoji in front is for Telegram.
  const said = text.replace(/^\p{Extended_Pictographic}\uFE0F?\s+/u, '')
  const mine = ++toasting
  const place = document.getElementById('toast')
  const close = () => {
    if (mine !== toasting) return
    draw(place)
    place.hidePopover?.()
  }
  // Shown anew, it's over whatever is open by now: a sheet, too.
  place.hidePopover?.()
  place.showPopover?.()
  draw(place, h('div', { 'data-key': `t${mine}` },
    h('span', { role: o.bad ? 'alert' : null }, said),
    o.undo && h('button', { type: 'button', onclick: () => (close(), o.undo()) }, 'Undo'),
    o.bad && h('button', { type: 'button', 'aria-label': 'Close', onclick: close }, '✕')))
  setTimeout(close, o.bad || o.undo ? 12_000 : 4500)
}
