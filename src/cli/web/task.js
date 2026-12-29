// One task, on a page of its own: what you asked, what Claude answered, what it changed and what to do
// with that. While it runs: its steps, and its screen to type into.

const task = { id: 0 }

function openTask(id) {
  if (task.id !== id) {
    Object.assign(task, { id, detail: null, error: '', whole: false, diff: null, patches: {}, opened: new Set(), screen: null, watching: false, together: [], checked: 0 })
    delete typed.say
  }
  loadTask()
  loadDiff()
}

/** What the lists don't have: the whole prompt and answer, the plan, and the tasks on the same branch. */
async function loadTask() {
  const { id } = task
  const result = await ask('task', { job: id })
  if (task.id !== id) return
  if (result.ok) task.detail = result.data
  task.error = result.code === 'not-found' ? result.error : ''
  render()
  if (!result.ok || !finishedActions(result.data.job).settle) return
  const { job } = result.data
  const near = await ask('jobs', { recent: 100, status: 'done' })
  if (task.id !== id || !near.ok) return
  task.together = near.data.recent.filter(j => j.branch === job.branch && !j.branchNote).map(j => j.id)
  render()
}

/** The files it changed; what you've opened is read again when it has changed since. */
async function loadDiff() {
  const { id } = task
  task.checked = Date.now()
  const result = await ask('diff', { job: id })
  if (task.id !== id || !result.ok) return
  task.diff = result.data
  for (const f of result.data.files) if (task.opened.has(f.path) && task.patches[f.path]?.size !== sizeOf(f)) loadPatch(f)
  render()
}

const sizeOf = f => `${f.added}/${f.removed}`

async function loadPatch(f) {
  const { id } = task
  const result = await ask('diff', { job: id, file: f.path })
  if (task.id !== id) return
  task.patches[f.path] = result.ok ? { ...result.data, size: sizeOf(f) } : { error: result.error, size: sizeOf(f) }
  render()
}

let peeking = false

async function loadScreen() {
  if (peeking) return
  peeking = true
  const { id } = task
  const result = await ask('peek', { job: id, lines: 60 })
  peeking = false
  if (task.id !== id) return
  if (result.ok) task.screen = result.data?.text ?? ''
  render()
}

/** Every two seconds while it's looked at: a running task's screen, if it's open, and now and then its changes. */
function followTask() {
  const job = task.id && jobHere()
  if (!job || !atWork(job)) return
  if (task.watching) loadScreen()
  if (Date.now() - task.checked > 8000) loadDiff()
}

const atWork = job => job.status === 'running' || job.status === 'held'

/** The task as it stands. The lists are the newest, but have only the start of a long prompt. */
function jobHere() {
  const s = state.snapshot
  const live = [...running(s), ...s.queued, ...s.recent].find(j => j.id === task.id)
  const known = task.detail?.job
  return live && known ? { ...known, ...live, prompt: known.prompt } : (known ?? live ?? null)
}

const goTo = id => (location.hash = taskLink(id))

function taskView(from) {
  const s = state.snapshot
  const now = Date.now()
  const job = jobHere()
  const back = h('p.back.soft', { 'data-key': 'back' }, h('a', { href: `#${from}` }, `‹ ${PARTS[from]}`))
  if (!job) return [back, h('h1', { tabindex: '-1', 'data-key': 'h1' }, `#${task.id}`), task.error && h('p.note.soft', { 'data-key': 'gone' }, task.error)]
  const needs = needsYou(s).filter(n => n.job?.id === job.id)
  const ended = !atWork(job) && job.status !== 'queued'
  const place = s.queued.findIndex(j => j.id === job.id)
  const stands = ended ? [endOf(job), job.finishedAt && `${duration(now - job.finishedAt)} ago`] : atWork(job) ? [sentence(phaseOf(job)), timeOf(job, now)] : ['Waiting', waitsFor(job, now, signedOut())]
  return [
    back,
    h('header.about', { 'data-key': 'about' }, h('h1', { tabindex: '-1' }, h('span.num', `#${job.id}`), ' ', chatNameOf(job) ?? placeOf(job)),
      h('p', [chatNameOf(job) && placeOf(job), ...stands].filter(Boolean).join(' · ')),
      job.session && job.chatTitle && !inChain(job) && h('p', { 'data-key': 'name' }, h('button.plain', { type: 'button', onclick: () => renameSheet({ session: job.session, title: job.chatTitle }, projectOf(job.folder)) }, 'Rename'))),
    askedPart(job),
    needs.length > 0 && part('needs', 'Needs you', null, h('ul.group', needs.map(n => needCard(n, true)))),
    atWork(job) && workPart(job, needs, now),
    place >= 0 && h('ul.group.gap', { 'data-key': 'waits' }, waitingRow(job, place, s.queued, now, true)),
    ended && answerPart(job),
    changesPart(job, ended),
    atWork(job) && job.status === 'running' && screenPart(job),
    task.detail?.plan && job.mode !== 'plan' && h('details.group.gap', { 'data-key': 'plan' }, h('summary', 'The plan'), h('div.said', prose(task.detail.plan))),
    detailsPart(job),
    ended && finishedActions(job).followUp && part('follow', 'Follow up', null, compose(`follow-${job.id}`, { ask: 'What next, in the same conversation?', label: 'Send', job, send: async d => {
      const id = await queue(`follow-${job.id}`, d)
      if (id) goTo(id)
    } })),
  ]
}

function askedPart(job) {
  const long = job.prompt.length > 420 || job.prompt.split('\n').length > 6
  // They're kept under a name of their own: "e4502efc-notes.txt".
  const files = (job.attachments ?? []).map(name => name.replace(/^[0-9a-f]{8}-/, ''))
  return h('div.group.gap', { 'data-key': 'asked' },
    h('div.said', h('p', { class: `asked${long && !task.whole ? ' cut' : ''}` }, job.prompt)),
    files.length > 0 && h('p.note.soft', `With ${files.join(', ')}`),
    long && h('button.whole', { type: 'button', 'aria-expanded': String(task.whole), onclick: () => {
      task.whole = !task.whole
      render()
    } }, h('span.soft', task.whole ? 'Show less' : 'Show all of it')))
}

function workPart(job, needs, now) {
  const steps = state.steps[job.id] ?? []
  // What it needs says it all, and has the buttons.
  const said = needs.some(n => n.kind === 'held' || n.kind === 'stalled')
  if (said && steps.length === 0) return null
  return h('ul.group.gap', { 'data-key': 'work' }, h('li.line',
    job.waiting ? doing(job, now) : steps.length > 0 ? h('ul.steps', steps.slice(-6).map(x => h('li', h('span', x.tool), x.detail && h('code', x.detail.split('\n')[0].slice(0, 300))))) : h('p.soft', 'Its steps show here as it takes them.'),
    !said && jobButtons(job)))
}

function answerPart(job) {
  const answer = task.detail ? task.detail.answer : job.summary
  const can = finishedActions(job)
  const again = async () => {
    const result = await tell('control', { action: 'retry', job: job.id })
    if (result.ok && result.data?.job && result.data.job !== job.id) goTo(result.data.job)
  }
  const go = async () => {
    const result = await tell('queue', goAhead(job, state.snapshot.defaults), { undo: r => takeOut(r.data.job.id) })
    if (result.ok) goTo(result.data.job.id)
  }
  return part('answer', job.status === 'done' ? 'Claude’s answer' : 'How it ended', null, h('div.group',
    job.status !== 'done' && h('p.said', { class: `said${job.status === 'failed' ? ' fail' : ''}`, 'data-key': 'error' }, whyEnded(job)),
    answer ? h('div.said', { 'data-key': 'said' }, prose(answer)) : job.status === 'done' && h('p.said.soft', { 'data-key': 'said' }, 'It ended without a last word.'),
    (can.retry || can.doIt) && h('div.foot', { 'data-key': 'foot' },
      can.retry && button('Try again', `retry-${job.id}`, again, { kind: 'main' }),
      can.doIt && button('Do it', `doit-${job.id}`, go, { kind: 'main' }),
      can.doIt && h('span.soft', 'It only answered. This has it do what it proposed.'))))
}

// --- what changed -----------------------------------------------------------------------------------

const counts = (added, removed) => (added === null && removed === null ? h('span.soft', 'Binary') : h('span', h('span.plus', `+${added ?? 0}`), ' ', h('span.minus', `−${removed ?? 0}`)))

function changesPart(job, ended) {
  const d = task.diff
  const files = d?.files ?? []
  const branch = ended && branchFoot(job)
  // Only answering changes nothing, and a task that waits hasn't yet.
  if (job.status === 'queued' || (files.length === 0 && !branch && (!d || !ended || howOf(job) === 'ask'))) return null
  const total = k => files.reduce((sum, f) => sum + (f[k] ?? 0), 0)
  const note = !d ? '' : d.basis === 'none' ? 'Nothing to show: the folder isn’t a git repo, or it’s gone.' : files.length === 0 ? 'Nothing.' : d.basis === 'since-start' ? 'Everything since it started, what you changed yourself too.' : d.truncated ? 'These are the first of them: there are more.' : ''
  return part('changes', ended ? 'What changed' : 'Changed so far', files.length > 0 && h('span.soft', `${files.length} file${files.length === 1 ? '' : 's'} `, counts(total('added'), total('removed'))), h('div.group',
    files.map(fileRow),
    note && h('p.note.soft', { 'data-key': 'note' }, note),
    branch))
}

function fileRow(f) {
  const patch = task.patches[f.path]
  const what = { added: 'New', deleted: 'Deleted', renamed: `Was ${f.from}` }[f.status]
  const open = e => {
    if (!e.target.open) return task.opened.delete(f.path)
    task.opened.add(f.path)
    if (patch?.size !== sizeOf(f)) loadPatch(f)
  }
  return h('details.file', { 'data-key': `f-${f.path}`, ontoggle: open }, h('summary', h('code', f.path), what && h('span.soft', what), counts(f.added, f.removed)),
    patch && (patch.error || patch.binary || !patch.patch ? h('p.note.soft', patch.error ?? (patch.binary ? 'It isn’t text, so there’s nothing to compare.' : 'Only its name or its rights changed.')) : [
      once(h('pre.patch', { tabindex: '0', 'data-key': 'patch' }), patch.patch, () => patchLines(patch.patch).map(l => h(`div.${l.kind}`, h('i', l.was && String(l.was)), h('i', l.is && String(l.is)), h('b', l.text || ' ')))),
      patch.truncated && h('p.note.soft', { 'data-key': 'cut' }, 'The rest is too long to show here.'),
    ]))
}

/** A finished task's own branch: what to do with it, or what became of it. */
function branchFoot(job) {
  const can = finishedActions(job)
  if (can.pullRequest) {
    return h('div.foot', { 'data-key': 'foot' }, h('a', { href: can.pullRequest, target: '_blank', rel: 'noreferrer' }, 'Its pull request'), h('span.soft', ''),
      button('Merge it on GitHub', `prmerge-${job.id}`, () => tell('pr.merge', { url: can.pullRequest }), { sure: 'Merge it there?' }))
  }
  if (!can.settle) return job.branchNote && h('p.note.soft', { 'data-key': 'foot' }, job.branchNote)
  const others = task.together.filter(id => id !== job.id)
  // `all`: you were told whose work goes with it.
  const settle = (action, all = false) => async () => {
    await tell('branch', { job: job.id, action, ...(all ? { all } : {}) })
    await loadTask()
  }
  const about = [
    others.length > 0 ? `${others.map(id => `#${id}`).join(', ')} worked on the same branch: it all goes together.` : '',
    job.stackedOn ? `It builds on #${job.stackedOn}: merging it brings that work in too.` : '',
  ].filter(Boolean).join(' ')
  return h('div.line.settle', { 'data-key': 'foot' }, h('p.soft', 'On its own branch, ', h('code', job.branch)), about && h('p.soft', about),
    h('div.buttons',
      // One that failed or was killed is rather tried again.
      button('Merge', `merge-${job.id}`, settle('merge'), { kind: job.status === 'done' ? 'main' : undefined }),
      button('Open a pull request', `pr-${job.id}`, settle('pr'), { sure: 'Push it to GitHub?' }),
      button('Discard', `discard-${job.id}`, settle('discard', others.length > 0), { kind: 'gone', sure: others.length > 0 ? `Throw away the work of ${others.length + 1} tasks?` : 'Throw its work away?' })))
}

// --- its screen -------------------------------------------------------------------------------------

const KEYPAD = [['1', '1'], ['2', '2'], ['3', '3'], ['Enter', 'Enter'], ['Esc', 'Escape'], ['↑', 'Up'], ['↓', 'Down'], ['Tab', 'Tab'], ['⇧Tab', 'BTab']]

function screenPart(job) {
  const type = async () => {
    const text = (typed.say ?? '').trim()
    if (!text) return
    const result = await tell('say', { text, job: job.id })
    if (result.ok) typed.say = ''
    loadScreen()
  }
  const press = key => async () => {
    const result = await ask('keys', { keys: [key], job: job.id })
    // Pressing says nothing more than the screen does, unless it wasn't pressed.
    if (!result.ok || !result.text?.startsWith('Pressed') || result.text.includes('but not')) toast(result.error ?? result.text, { bad: true })
    await pause(250)
    loadScreen()
  }
  const watch = e => {
    task.watching = e.target.open
    if (task.watching) loadScreen()
  }
  return h('details.group.gap', { 'data-key': 'screen', ontoggle: watch }, h('summary', 'Its screen'),
    h('div.line',
      h('pre.screen', { tabindex: '0', 'data-key': 'pre' }, task.screen === null ? '…' : task.screen || 'Nothing on it.'),
      h('div.side', { 'data-key': 'type' }, field('say', 'Type to Claude', { send: type }), button('Send', `say-${job.id}`, type)),
      h('div.keys', { 'data-key': 'keys' }, KEYPAD.map(([label, key]) => button(label, `key-${key}`, press(key), { name: `Press ${key}` })))))
}

function detailsPart(job) {
  const many = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))
  const u = job.usage
  const now = Date.now()
  const facts = [
    ['Folder', h('code', projectOf(job.folder))],
    job.workDir && job.workDir !== projectOf(job.folder) && ['Works in', h('code', job.workDir)],
    job.branch && ['Branch', h('code', job.branch)],
    ['How', setupOf(job, state.snapshot.modelNames)],
    ['Sent', clock(job.createdAt, now)],
    job.startedAt && ['Started', clock(job.startedAt, now)],
    job.maxMinutes && ['Time limit', limitText(job.maxMinutes)],
    typeof job.contextPct === 'number' && ['Conversation', `${Math.round(job.contextPct)}% full`],
    u && u.output > 0 && ['Tokens', `${many(u.input + u.cacheRead + u.cacheWrite)} read, ${many(u.output)} written`],
    typeof job.costUsd === 'number' && job.costUsd > 0 && ['Cost', `$${job.costUsd.toFixed(2)}, as Claude Code counts it`],
  ].filter(Boolean)
  return h('details.group.gap', { 'data-key': 'details' }, h('summary', 'Details'), h('dl.facts', facts.map(([name, value]) => h('div', { 'data-key': name }, h('dt', name), h('dd', value)))))
}
