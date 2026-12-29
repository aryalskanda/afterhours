// The parts of the page, and moving between them: the address says which one shows (#tasks, #finished,
// #settings, #commands, or #task-12 for one task), so Back and a reload do what they should.

const PARTS = { tasks: 'Tasks', finished: 'Finished', settings: 'Settings', commands: 'Commands' }
const VIEWS = { tasks: tasksView, finished: finishedView, settings: settingsView, task: () => taskView(shown.from) }

const by = id => document.getElementById(id)
const name = document.title
/** What shows now. `from`: where the open task was picked, to go back to. */
const shown = { part: '', id: 0, from: 'tasks', entered: false }

function go() {
  const hash = location.hash.slice(1)
  const id = Number(/^task-(\d{1,9})$/.exec(hash)?.[1] ?? 0)
  const next = id ? 'task' : Object.hasOwn(PARTS, hash) ? hash : 'tasks'
  if (next === shown.part && id === shown.id) return
  const first = !shown.part
  if (id && (shown.part === 'tasks' || shown.part === 'finished')) shown.from = shown.part
  Object.assign(shown, { part: next, id, entered: false })
  enter()
  show()
  if (first) return
  // Its name is read out, and Tab goes on from there.
  scrollTo(0, 0)
  by(next === 'commands' ? 'commands' : 'view').querySelector('h1')?.focus({ preventScroll: true })
}

/** Looks up what the part shows beyond how things stand; as soon as that's known. */
function enter() {
  if (shown.entered || !state.snapshot) return
  shown.entered = true
  if (shown.part === 'task') openTask(shown.id)
  if (shown.part === 'finished') lookBack()
  if (shown.part === 'settings') loadSettings()
}

let drawing = 0

/** Draws the page again, once for all that changes at the same moment. */
function render() {
  drawing ||= setTimeout(show)
}

function show() {
  clearTimeout(drawing)
  drawing = 0
  const s = state.snapshot
  const needs = s ? needsYou(s).length : 0
  // Seen from another tab as well.
  document.title = needs > 0 ? `(${needs}) ${name}` : name
  by('count').textContent = needs
  by('count').hidden = needs === 0
  for (const tab of document.querySelectorAll('.tab')) {
    if (tab.hash === `#${shown.part === 'task' ? shown.from : shown.part}`) tab.setAttribute('aria-current', 'page')
    else tab.removeAttribute('aria-current')
  }
  const view = by('view')
  by('commands').hidden = shown.part !== 'commands'
  view.hidden = shown.part === 'commands'
  view.classList.toggle('stale', state.link === 'lost' || state.link === 'expired')
  draw(by('banner'), banner())
  if (!view.hidden) draw(view, h('div', { 'data-key': `${shown.part}-${shown.id}` }, s && VIEWS[shown.part]()))
  drawSheet()
}

/** Why what you see may not be how it is now. */
function banner() {
  const [title, text] = {
    lost: ['Afterhours doesn’t answer', 'If it’s only restarting, this page goes on by itself. If it was stopped, the Commands part has how to start it.'],
    expired: ['This page has to be opened again', 'It works for a week at a time. In a terminal, type:'],
    later: ['This page is waiting', 'Only four of them stay up to date at once. Click anywhere, and it’s this one’s turn.'],
  }[state.link] ?? []
  return title && h('ul.group', { role: 'status' }, h('li.line', h('div.side', icon('bad'), h('div', h('p', title), h('p.soft', text))), state.link === 'expired' && h('div.command', h('code', 'cq web'), h('button.copy', { type: 'button', 'aria-label': 'Copy cq web' }, 'Copy'))))
}

let last = ''

addEventListener('taken', () => {
  enter()
  const s = state.snapshot
  const job = shown.part === 'task' && [...running(s), ...s.queued, ...s.recent].find(j => j.id === shown.id)
  const now = `${s.recent[0]?.id} ${job && `${job.id} ${job.status} ${job.phase} ${job.branchNote}`}`
  if (now === last) return
  last = now
  // A task ended or moved on: its answer and changes are there, it's in the list of finished ones, and
  // its conversation is the one to go on with.
  for (const known of Object.values(chats)) known.at = 0
  if (shown.part === 'task') openTask(shown.id)
  if (shown.part === 'finished' && past.list?.length <= 25) lookBack()
})
addEventListener('checked', e => {
  state.checks = e.detail
  render()
})
addEventListener('hashchange', go)
document.addEventListener('visibilitychange', () => !document.hidden && render())

setInterval(() => {
  if (document.hidden) return
  if (shown.part === 'task') followTask()
  // A sign-in can be under way from any part.
  followSwitch()
  if (shown.part === 'settings') followUpdate()
}, 2000)
// "3m", "in 5m": they go on while nothing else changes.
setInterval(() => !document.hidden && render(), 15_000)

go()
live()
