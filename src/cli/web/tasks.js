// The Tasks part: what needs you, a new task, what runs and waits, the usage limits, and what
// finished lately. And Finished: every task that's done, to search through.

const taskLink = id => `#task-${id}`
/** The answers you're giving to Claude's questions, by request: { picks, text } for each. */
const answers = {}
/** The waiting task whose buttons show. */
let unfolded = 0

/** What's opened with "Deny…" and "Ask for changes…": something to type under the buttons. */
const asking = {}

/** Its conversation's name, then what it was asked. */
const named = job => (chatNameOf(job) ? [chatNameOf(job), ' ', h('span.soft.asks', titleOf(job))] : titleOf(job))
const jobTitle = (job, id = job?.id) => [h('span.num', `#${id}`), ' ', job ? named(job) : '']
const linked = job => h('a.title', { href: taskLink(job.id) }, jobTitle(job))

/** Settles a request. Someone else may have been faster: then what it says is that. */
const answer = (code, body, said) => tell('answer', { code, ...body }, { said })

function left(at, now) {
  return at && at > now ? duration(at - now) : null
}

// --- needs you --------------------------------------------------------------------------------------

/** `bare`: on the task's own page, which says what it's about. */
function needCard(n, bare = false) {
  const now = Date.now()
  const draw = { permission: permissionCard, question: questionCard, prompt: promptCard, review: reviewCard, trust: trustCard, held: heldCard, stalled: stalledCard, chain: chainCard }[n.kind]
  const [title, ...inside] = draw(n, now)
  return h('li.line.need', { 'data-key': `n-${n.key}` },
    h('div', h('h3', title), n.job && !bare && h('p.soft', h('a', { href: taskLink(n.job.id) }, `#${n.job.id}`), ` ${titleOf(n.job).slice(0, 160)} · ${placeOf(n.job)}`)),
    inside)
}

/** A field under the buttons, for saying why or what else. */
function askMore(key, words, label, send) {
  if (!asking[key]) return null
  const go = async () => {
    const text = (typed[key] ?? '').trim()
    if (!text) return document.querySelector(`[data-key="f-${key}"]`)?.focus()
    await send(text)
    delete asking[key]
    delete typed[key]
  }
  return h('div.side', { 'data-key': `more-${key}` }, field(key, words, { lines: 2, send: go }), button(label, `go-${key}`, go))
}

function more(key, label) {
  return h('button', { type: 'button', 'data-key': `m-${key}`, 'aria-expanded': String(Boolean(asking[key])), onclick: () => {
    asking[key] = !asking[key]
    show()
    if (asking[key]) document.querySelector(`[data-key="f-${key}"]`).focus()
  } }, label)
}

function permissionCard({ approval: a }, now) {
  const { risk } = a
  const soon = left(a.expiresAt, now)
  return [
    `Claude wants to use ${a.tool ?? 'a tool'}`,
    risk?.summary && h('p.soft', { 'data-key': 'what' }, risk.summary),
    a.detail && h('pre', { 'data-key': 'detail', tabindex: '0' }, a.detail),
    risk?.reasons.length > 0 && h('p.warned', { class: `warned ${risk.level}`, 'data-key': 'risk' }, icon('bad'), h('span', `${risk.reasons.join('. ')}.`)),
    h('div.buttons', { 'data-key': 'buttons' },
      button('Allow', `allow-${a.code}`, () => answer(a.code, { decision: 'allow' }), { kind: 'main' }),
      button('Deny', `deny-${a.code}`, () => answer(a.code, { decision: 'deny' })),
      more(`why-${a.code}`, 'Deny, and say why…')),
    askMore(`why-${a.code}`, 'What should Claude know, or do instead?', 'Deny', text => answer(a.code, { decision: 'deny', text })),
    a.suggestions?.length > 0 && h('details', { 'data-key': 'rules' }, h('summary.plain', 'Allow it and stop asking'), h('div.menu', a.suggestions.map((s, rule) => button(s.label, `rule-${a.code}-${rule}`, () => answer(a.code, { decision: 'allow', rule }))))),
    h('p.soft', { 'data-key': 'left' }, [a.allowedBefore ? `You’ve allowed this ${a.allowedBefore === 1 ? 'once' : `${a.allowedBefore} times`} before.` : '', soon ? `Without an answer it’s denied in ${soon}.` : ''].filter(Boolean).join(' ')),
  ]
}

function questionCard({ approval: a }, now) {
  const mine = (answers[a.code] ??= a.questions.map(() => ({ picks: [], text: '' })))
  const soon = left(a.expiresAt, now)
  const said = mine.map(x => (x.text.trim() ? { text: x.text.trim() } : x.picks.length > 0 ? { picks: x.picks } : undefined))
  const send = async () => {
    const result = await answer(a.code, { decision: 'answer', text: describeAnswers(a.questions, said) })
    if (result.ok) delete answers[a.code]
  }
  return [
    a.questions.length === 1 ? 'Claude asks' : `Claude asks ${a.questions.length} things`,
    a.questions.map((q, i) => {
      const x = mine[i]
      const choose = (k, on) => {
        x.picks = q.multiSelect ? [...x.picks.filter(p => p !== k), ...(on ? [k] : [])].sort((p, r) => p - r) : [k]
        x.text = ''
        render()
      }
      return h('fieldset', { 'data-key': `q${i}` }, h('legend', words(q.question)),
        (q.options ?? []).map((o, k) => h('label.option', { 'data-key': `o${k}` },
          h('input', { type: q.multiSelect ? 'checkbox' : 'radio', name: `${a.code}-${i}`, checked: x.picks.includes(k), onchange: e => choose(k, e.target.checked) }),
          h('span', o.label, o.description && h('span.soft', h('br'), words(o.description))))),
        h('input.field', { 'data-key': 'own', 'aria-label': 'Your own answer', placeholder: q.options?.length ? 'Or your own answer' : 'Your answer', value: x.text, oninput: e => {
          x.text = e.target.value
          if (x.text.trim()) x.picks = []
          render()
        }, onkeydown: e => {
          if (e.key === 'Enter' && !e.isComposing && said.every(Boolean)) e.currentTarget.closest('.need').querySelector('.main').click()
        } }))
    }),
    h('div.buttons', { 'data-key': 'buttons' }, button('Answer', `answer-${a.code}`, send, { kind: 'main', disabled: !said.some(Boolean) })),
    soon && h('p.soft', { 'data-key': 'left' }, `Without an answer, Claude decides itself in ${soon}.`),
  ]
}

function promptCard({ approval: a, job }, now) {
  const soon = left(a.expiresAt, now)
  const options = a.questions?.[0]?.options ?? []
  const what = !a.expiresAt ? 'The task is paused until you pick one.' : a.prompt.fallback ? `Without an answer it picks “${a.prompt.fallback}”${soon ? ` in ${soon}` : ''}.` : `Without an answer the task pauses${soon ? ` in ${soon}` : ''}, until you pick one.`
  return [
    a.prompt.title,
    a.prompt.lines.length > 0 && h('pre', { 'data-key': 'lines', tabindex: '0' }, a.prompt.lines.join('\n')),
    h('div.menu', { 'data-key': 'menu' }, options.map((o, k) => h('div', { 'data-key': `o${k}` }, button(o.label, `pick-${a.code}-${k}`, () => answer(a.code, { decision: 'answer', text: o.label })), o.description && h('p.soft', o.description)))),
    h('p.soft', { 'data-key': 'left' }, `It’s a menu in Claude’s terminal. ${what} `, job && h('a', { href: taskLink(job.id) }, 'See its screen')),
  ]
}

function reviewCard({ approval: a, job }, now) {
  const modes = Object.values(PERMISSIONS)
  const mode = typed[`mode-${a.code}`] ?? job?.mode ?? 'auto'
  const soon = left(a.expiresAt, now)
  return [
    'Claude’s plan is ready for you',
    h('div.sheetful', { 'data-key': 'plan', tabindex: '0' }, prose(a.plan ?? '(no plan)')),
    a.previousPlan && h('details', { 'data-key': 'before' }, h('summary.plain', 'The plan before this one'), h('div.sheetful', prose(a.previousPlan))),
    h('div.buttons', { 'data-key': 'buttons' },
      button('Approve', `allow-${a.code}`, () => answer(a.code, { decision: 'allow', ...(mode === job?.mode ? {} : { mode }) }), { kind: 'main' }),
      more(`change-${a.code}`, 'Ask for changes…')),
    askMore(`change-${a.code}`, 'What should be different?', 'Send', text => answer(a.code, { decision: 'deny', text })),
    h('label.soft', { 'data-key': 'mode' }, 'While it works: ', list('What it may do without asking', mode, modes.map(m => [m.execMode, m.label]), v => {
      typed[`mode-${a.code}`] = v
      render()
    })),
    soon && h('p.soft', { 'data-key': 'left' }, `Without an answer it’s approved in ${soon}.`),
  ]
}

function trustCard({ approval: a }) {
  return [
    `Trust ${baseName(a.folder ?? '')}?`,
    h('p.soft', { 'data-key': 'what' }, `Claude Code runs here for the first time: ${a.folder}. In a folder it trusts, it can read, change and run what’s there.`),
    h('div.buttons', { 'data-key': 'buttons' },
      button('Trust it', `allow-${a.code}`, () => answer(a.code, { decision: 'allow' }), { kind: 'main' }),
      button('Cancel the task', `deny-${a.code}`, () => answer(a.code, { decision: 'deny' }))),
  ]
}

function heldCard({ job }) {
  const conflict = job.holdReason === 'conflict'
  const signIn = waitsForSignIn(job)
  return [
    conflict ? 'Its conversation is open somewhere else' : `Paused: ${job.holdReason ?? 'it needs you'}`,
    conflict && h('p.soft', { 'data-key': 'what' }, 'It starts by itself once you close it there. “Take over” closes it there and goes on here.'),
    signIn && h('p.soft', { 'data-key': 'what' }, 'It goes on by itself once you sign in.'),
    jobButtons(job, true),
  ]
}

function stalledCard({ job }, now) {
  return [`Not moving for ${duration(now - job.stalled.since)}`, h('p.soft', { 'data-key': 'what' }, `${sentence(job.stalled.reason)}. “Retry” starts Claude again in the same conversation.`), jobButtons(job, true)]
}

function chainCard({ chain: c, key }, now) {
  const free = c.ideas.filter(i => i.job === null)
  const say = (words, body) => tell('chain.answer', { chain: c.id, round: c.round, ...body }, { said: words })
  const stop = [more(`steer-${c.id}`, 'Steer…'), button('Stop the chain reaction', `stop-${key}`, () => tell('chain.stop', { chain: c.id, now: false }))]
  const idea = i => [h('strong', `${i.n}. ${i.title}`), i.why && h('span.soft', h('br'), words(i.why))]
  const until = h('p.soft', { 'data-key': 'left' }, withoutAnswer(c, now))
  if (c.ask.kind === 'next') {
    const next = c.ideas.find(i => i.n === c.ask.n)
    return [`Next in the chain reaction in ${baseName(c.folder)}`, next && h('p', { 'data-key': 'next' }, idea(next)), h('div.buttons', { 'data-key': 'buttons' }, button('Go ahead', `go-${key}`, () => say(undefined, { answer: 'go', n: c.ask.n }), { kind: 'main' }), button('Skip it', `skip-${key}`, () => say(undefined, { answer: 'skip', n: c.ask.n })), stop), steering(c), until]
  }
  const picked = (typed[key] ??= [])
  const tick = (n, on) => {
    typed[key] = [...picked.filter(p => p !== n), ...(on ? [n] : [])].sort((a, b) => a - b)
    render()
  }
  return [
    `${free.length} idea${free.length === 1 ? '' : 's'} for ${baseName(c.folder)}. Which ones?`,
    h('div', { 'data-key': 'ideas' }, free.map(i => h('label.option', { 'data-key': `i${i.n}` }, h('input', { type: 'checkbox', checked: picked.includes(i.n), onchange: e => tick(i.n, e.target.checked) }), h('span', idea(i))))),
    h('div.buttons', { 'data-key': 'buttons' },
      picked.length > 0
        ? button(`Start the picked (${picked.length})`, `pick-${key}`, () => say(undefined, { answer: 'pick', ideas: picked }), { kind: 'main' })
        : button(free.length === 1 ? 'Start it' : 'Start all', `all-${key}`, () => say(undefined, { answer: 'all' }), { kind: 'main' }),
      button('Other ideas', `more-${key}`, () => say(undefined, { answer: 'more' })), stop),
    steering(c),
    until,
  ]
}

/** What you say to a chain reaction while it goes on: the field for it, and what its next ideas have yet to take in. */
function steering(c) {
  const direct = (body, said) => tell('chain.direct', { chain: c.id, ...body }, { said })
  return [
    askMore(`steer-${c.id}`, 'What should it keep in mind for its next ideas?', 'Steer', text => direct({ note: text })),
    (c.notes ?? []).filter(n => !n.used).map(n => h('div.side', { 'data-key': `note-${n.at}` }, h('p.soft', `“${n.text}”, for its next ideas`), button('Take back', `unnote-${c.id}-${n.at}`, () => direct({ unnote: n.at }, 'Taken back.')))),
  ]
}

// --- what runs and waits ----------------------------------------------------------------------------

/** A running task's buttons. In "Needs you", the usual one stands out. */
function jobButtons(job, needs = false) {
  const asked = job.status === 'held' && state.snapshot.approvals.some(a => a.job === job.id && a.prompt)
  return h('div.buttons', { 'data-key': 'buttons' }, runningActions(job, asked).map((a, i) => button(a.label, `${a.do}-${job.id}`, () => (a.do === 'signin' ? signInSheet() : tell('control', { action: a.do, job: job.id }, { said: a.said })), { sure: a.sure, kind: needs && i === 0 ? 'main' : undefined, name: `${a.label} #${job.id}` })))
}

/** What it's doing, live: its last step, or why it's still open. */
function doing(job, now) {
  if (job.waiting) {
    const { commands, endsAt } = job.waiting
    const what = commands.length === 1 ? 'a command it started' : `${commands.length} commands it started`
    return h('p.soft', { 'data-key': 'doing' }, `Claude has answered. It stays open for ${what}${commands.length > 0 ? ` (${commands.slice(0, 2).join(', ')}${commands.length > 2 ? ', …' : ''})` : ''}${endsAt ? `, until ${clock(endsAt, now)} at the latest` : ''}.`)
  }
  const step = state.steps[job.id]?.at(-1)
  return step && h('p.soft', { 'data-key': 'doing' }, h('span', step.tool), step.detail && [' ', h('code', step.detail.split('\n')[0].slice(0, 200))])
}

const timeOf = (job, now) => (job.startedAt ? duration(now - job.startedAt) : '')

function runningRow(job, now) {
  return h('li.line', { 'data-key': `j-${job.id}` },
    h('div.side', h('h3', linked(job)), jobButtons(job)),
    h('p.soft', { 'data-key': 'how' }, [placeOf(job), phaseOf(job), timeOf(job, now)].filter(Boolean).join(' · ')),
    doing(job, now))
}

/** A chain reaction that's under way: its tasks are listed like any other, this says what they're part of. */
function chainRow(c) {
  const now = c.ideas.find(i => i.state === 'building')
  const then = c.ideas.filter(i => i.state === 'picked')
  const tally = [c.built && `${c.built} built`, c.failed && `${c.failed} failed`, c.skipped && `${c.skipped} left out`].filter(Boolean).join(', ')
  const line = [c.stage === 'finding' ? 'Looking for ideas' : now ? `Building “${now.title}”` : '', c.stopping ? 'then it stops' : then.length > 0 ? `then ${then.length} more` : '', tally].filter(Boolean).join(' · ')
  const stop = (label, key, at, sure) => button(label, `${key}-${c.id}`, () => tell('chain.stop', { chain: c.id, now: at }), { sure })
  return h('li.line', { 'data-key': `ch-${c.id}` },
    h('div.side', { 'data-key': 'side' }, h('h3', `Chain reaction in ${baseName(c.folder)}`), h('div.buttons', !c.stopping && more(`steer-${c.id}`, 'Steer…'), now && !c.stopping && stop('Stop after this one', 'after', false), stop('Stop now', 'now', true, 'Drop what it’s building?'))),
    line && h('p.soft', { 'data-key': 'how' }, line),
    !c.stopping && steering(c))
}

const takeBack = id => () => tell('job', { action: 'restore', job: id })

/** `bare`: on the task's own page. */
function waitingRow(job, i, all, now, bare = false) {
  const act = (action, body, o) => tell('job', { action, job: job.id, ...body }, o)
  const mine = bare || unfolded === job.id
  const move = (label, to, words) => button(label, `${words}-${job.id}`, () => act('move', { to }, { said: '' }), { kind: 'square', disabled: to < 0 || to >= all.length, name: `Move #${job.id} ${words}`, title: `Move ${words}` })
  return h('li.line', { 'data-key': `j-${job.id}` },
    !bare && h('div.side', h('h3', linked(job)), h('div.buttons', all.length > 1 && [move('↑', i - 1, 'up'), move('↓', i + 1, 'down')], h('button.square', { type: 'button', 'aria-expanded': String(mine), 'aria-label': `More for #${job.id}`, onclick: () => {
      unfolded = mine ? 0 : job.id
      render()
    } }, '⋯'))),
    !bare && h('p.soft', { 'data-key': 'how' }, [placeOf(job), waitsFor(job, now, signedOut()), setupOf(job, state.snapshot.modelNames)].filter(Boolean).join(' · ')),
    mine && h('div.buttons', { 'data-key': 'more' },
      i > 0 && button('Run next', `top-${job.id}`, () => act('top')),
      job.onHold ? button('Release', `release-${job.id}`, () => act('release')) : button('Hold', `hold-${job.id}`, () => act('hold')),
      button('Change', `change-${job.id}`, () => changeTask(job.id)),
      button('Remove', `remove-${job.id}`, () => act('remove', {}, { undo: () => takeBack(job.id) }))))
}

/** Changing a task that waits. It doesn't start meanwhile; when this is left open, the lock is renewed. */
async function changeTask(id) {
  const lock = () => ask('job', { action: 'lock', job: id })
  const result = await lock()
  if (!result.ok) return toast(result.error, { bad: true })
  const { job } = result.data
  const key = `change-${id}`
  const renew = setInterval(lock, 5 * 60_000)
  const over = () => {
    clearInterval(renew)
    dropDraft(key)
  }
  const save = async d => {
    const saved = await tell('job', { action: 'edit', job: id, prompt: d.prompt, options: optionsOf(d, Date.now(), true) })
    // It may be gone from the queue: what you wrote stays, to copy.
    if (!saved.ok) return
    over()
    closeSheet(true)
  }
  openSheet({
    title: `Change #${id}`,
    close: 'Cancel',
    inside: () => compose(key, { ask: 'What should Claude do?', label: 'Save', job, send: save }),
    left: () => {
      over()
      ask('job', { action: 'unlock', job: id })
    },
  })
}

function clearQueue() {
  return tell('control', { action: 'clear' }, {
    undo: r => r.data.removed.length > 0 && (async () => {
      // The first first, so each finds its place.
      for (const id of r.data.removed) await ask('job', { action: 'restore', job: id })
      refresh()
    }),
  })
}

// --- limits, and what's done ------------------------------------------------------------------------

function limitsPart(now) {
  const l = limitRows(state.snapshot.limits, now)
  if (l.rows.length + l.models.length === 0 && !l.blocked) return null
  const notes = [
    l.blocked ? `New tasks wait for the reset at ${clock(l.blocked, now)}.` : '',
    ...l.models.map(m => `${m.label} is at its limit until ${clock(m.until, now)}. Tasks use another model meanwhile.`),
    l.asOf ? `As of ${clock(l.asOf, now)}.` : '',
  ].filter(Boolean)
  return part('limits', 'Usage limits', null, h('div.group.rows',
    l.rows.map(r => h('div.limit', { 'data-key': r.label }, h('span', r.label), h('progress', { class: r.pct >= 90 ? 'full' : null, max: 100, value: r.pct, 'aria-label': `${r.label}: ${r.pct}% used` }), h('span.soft', `${r.pct}%${r.resets ? `, resets ${clock(r.resets, now)}` : ''}`))),
    notes.map(n => h('p.note.soft', { 'data-key': n }, n))))
}

function finishedRow(job, now) {
  return h('li.line', { 'data-key': `j-${job.id}` },
    h('div.side', { 'data-key': 'side' }, icon({ done: 'ok', failed: 'bad' }[job.status] ?? 'info', { done: 'ok', failed: 'failed' }[job.status] ?? ''), h('h3', linked(job))),
    h('p.soft', { 'data-key': 'how' }, [endOf(job), placeOf(job), job.finishedAt && `${duration(now - job.finishedAt)} ago`, job.branch && !job.branchNote && 'not merged yet'].filter(Boolean).join(' · ')),
    job.status === 'failed' && job.error && h('p.soft.fail', { 'data-key': 'why' }, job.error.slice(0, 300)))
}

// --- the two parts ----------------------------------------------------------------------------------

function tasksView() {
  const s = state.snapshot
  const now = Date.now()
  const needs = needsYou(s)
  const settledHere = new Set(needs.filter(n => n.kind === 'held' || n.kind === 'stalled').map(n => n.job.id))
  const runs = running(s).filter(j => !settledHere.has(j.id))
  const chains = (s.chains ?? []).filter(c => c.stage !== 'ended' && !c.ask)
  // What you took out of the queue yourself didn't finish.
  const lately = s.recent.filter(j => j.startedAt || j.error).slice(0, 5)
  const out = signedOut()
  // Signed out, a check says the same.
  const problem = !out && state.checks?.level === 'bad'
  const held = heldOf(s.limits, now)
  return [
    h('div.top', { 'data-key': 'top' }, h('h1', { tabindex: '-1' }, 'Tasks'), s.paused ? null : button('Pause', 'pause', () => tell('control', { action: 'pause' }, { said: 'Paused: nothing new starts. What runs goes on.' }), { title: 'Nothing new starts until you resume' })),
    out && h('ul.group.gap', { 'data-key': 'signedout' }, h('li.line', h('div.side', icon('bad'), h('div', h('p', 'Claude is signed out'), h('p.soft', 'Tasks wait, and go on by themselves once you sign in.')), button('Sign in', 'signin', signInSheet, { kind: 'main' })))),
    problem && h('ul.group.gap', { 'data-key': 'problem' }, h('li.line', h('div.side', icon('bad'), h('p', state.checks.title), h('a', { href: '#commands' }, 'See what')))),
    held && h('ul.group.gap', { 'data-key': 'held' }, h('li.line', h('div.side', h('div', h('p', `You have ${held}`), h('p.soft', 'It gives you the limit back right away, and what waits for it goes on by itself.')), h('a', { href: RESET_URL, target: '_blank', rel: 'noreferrer' }, 'Use it on claude.ai')))),
    s.paused && h('ul.group.gap', { 'data-key': 'paused' }, h('li.line', h('div.side', h('p', 'Paused: nothing new starts.'), button('Resume', 'resume', () => tell('control', { action: 'go' }), { kind: 'main' })))),
    needs.length > 0 && part('needs', 'Needs you', h('span.count', String(needs.length)), h('ul.group', needs.map(n => needCard(n)))),
    part('new', 'New task', null, compose('new', { ask: 'What should Claude do?', label: 'Send task', send: d => queue('new', d) })),
    runs.length + chains.length > 0 && part('running', 'Running', null, h('ul.group', runs.map(j => runningRow(j, now)), chains.map(chainRow))),
    s.queued.length > 0 && part('waiting', `Waiting (${s.queued.length})`, s.queued.length > 1 && button('Clear', 'clear', clearQueue, { sure: `Remove all ${s.queued.length}?` }), h('ul.group', s.queued.map((j, i) => waitingRow(j, i, s.queued, now)))),
    limitsPart(now),
    lately.length > 0 && part('lately', 'Finished lately', h('a.soft', { href: '#finished' }, 'All'), h('ul.group', lately.map(j => finishedRow(j, now)))),
  ]
}

/** Finished tasks that were looked up: what for, and what was found. */
const past = { query: '', status: '', list: null, more: false, busy: false, asked: 0 }

async function lookBack(older = false) {
  const mine = ++past.asked
  past.busy = true
  render()
  const before = older ? past.list?.at(-1)?.id : undefined
  const result = await ask('jobs', { recent: 25, ...(past.query.trim() ? { query: past.query.trim() } : {}), ...(past.status ? { status: past.status } : {}), ...(before ? { before } : {}) })
  if (mine !== past.asked) return
  past.busy = false
  if (result.ok) {
    past.list = older ? [...past.list, ...result.data.recent] : result.data.recent
    past.more = result.data.more
  } else toast(result.error, { bad: true })
  render()
}

let lookingBack = 0

function finishedView() {
  const now = Date.now()
  typed.past = past.query
  return [
    h('div.top', { 'data-key': 'top' }, h('h1', { tabindex: '-1' }, 'Finished')),
    h('div.search.gap', { 'data-key': 'search' },
      field('past', 'Search what you asked and what Claude answered', { placeholder: 'Search', input: text => {
        past.query = text
        clearTimeout(lookingBack)
        lookingBack = setTimeout(lookBack, 250)
      } }),
      list('Which ones', past.status, [['', 'All'], ['done', 'Done'], ['failed', 'Failed'], ['cancelled', 'Stopped']], v => {
        past.status = v
        lookBack()
      })),
    past.list?.length > 0 && h('ul.group', { 'data-key': 'list' }, past.list.map(j => finishedRow(j, now))),
    past.list?.length === 0 && h('p.note.soft', { 'data-key': 'none' }, past.query.trim() || past.status ? 'No task like that.' : 'Nothing has finished yet.'),
    past.more && h('p.note', { 'data-key': 'more' }, button('Older', 'older', () => lookBack(true), { disabled: past.busy })),
  ]
}
