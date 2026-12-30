// The Settings part: what new tasks start with, where Claude may work, when the
// computer stays awake, when chain reactions end by themselves, the Claude account, what Telegram and
// the apps tell you, and new versions.

const settings = { roots: null, power: null, account: null, update: null, /** The form of a branch's name while it's typed, and what it gives. */ names: null, /** What new tasks start with, from your change until it's saved. */ setup: null }
const SWITCHING = ['waiting', 'starting', 'link', 'checking']
const UPDATING = ['installing', 'restarting']

const has = feature => (state.snapshot.features ?? []).includes(feature)

async function loadSettings() {
  const put = (key, result) => {
    if (result.ok) settings[key] = result.data
    render()
  }
  ask('folders.roots').then(r => put('roots', r))
  loadPower()
  if (has('account.switch')) ask('account').then(r => put('account', r))
  if (has('update')) ask('update', { action: 'status' }).then(r => put('update', r))
}

async function loadPower() {
  if (!has('mac')) return
  const result = await ask('mac', { action: 'status' })
  if (result.ok) settings.power = result.data
  render()
}

/** Switching the account goes through a few steps by itself: they're followed while it's under way. */
async function followSwitch() {
  if (!SWITCHING.includes(settings.account?.switch.stage)) return
  const result = await ask('account')
  if (!result.ok) return
  settings.account = result.data
  // Said once: it goes on being the last thing that happened to the account.
  if (result.data.switch.stage === 'done') {
    toast('Signed in. What waited for it goes on.')
    if (sheet?.account) closeSheet(true)
  }
  render()
}

/** So does an update: until it didn't go in, or it did and this page loads again. */
async function followUpdate() {
  if (!UPDATING.includes(settings.update?.stage)) return
  const result = await ask('update', { action: 'status' })
  if (!result.ok) return
  settings.update = result.data
  render()
}

function settingsView() {
  const now = Date.now()
  return [
    h('div.top', { 'data-key': 'top' }, h('h1', { tabindex: '-1' }, 'Settings')),
    setupPart(),
    chainsPart(),
    rootsPart(),
    namesPart(),
    powerPart(now),
    accountPart(),
    tellsPart(),
    updatesPart(),
  ]
}

function setupPart() {
  const s = state.snapshot
  if (!s.defaults) return null
  const d = settings.setup ?? newDraft(s.defaults)
  const set = async what => {
    const next = (settings.setup = { ...d, ...what })
    render()
    const result = await ask('command', { text: defaultsOf(next) })
    if (!result.ok || !result.text.startsWith('Defaults:')) toast(result.error ?? result.text, { bad: true })
    // The last change counts; one before it says nothing any more.
    if (settings.setup !== next) return
    const now = await ask('snapshot')
    if (now.ok) take(now.data)
    settings.setup = null
    render()
  }
  return part('setup', 'New tasks', null, h('div.group.rows', setupRows(d, set)))
}

function chainsPart() {
  const c = state.snapshot.chainSettings
  if (!c) return null
  const keep = c.keepWeekly ?? 0
  const set = async n => {
    c.keepWeekly = Number(n)
    await tell('settings.chain', { keepWeekly: Number(n) }, { said: '' })
    refresh()
  }
  return part('chains', 'Chain reactions', null, h('div.group.rows',
    pick('Weekly limit', keep, keepChoices(keep), set, { hint: keep > 0 ? `An uncontrolled one stops once ${keep}% of the week is left. What it’s building then is finished first.` : null })))
}

function rootsPart() {
  const r = settings.roots
  if (!r) return null
  const set = (action, path, o) => async () => {
    const result = await tell('folders.roots.set', { action, path }, o)
    if (result.ok) settings.roots = result.data
    render()
  }
  return part('roots', 'Project folders', null, h('div.group',
    r.roots.map(f => h('div.line', { 'data-key': f.path }, h('div.side', h('div', h('p', f.name), h('p.soft', f.path)),
      r.roots.length > 1 && button('Remove', `root-${f.path}`, set('remove', f.path, { undo: () => set('add', f.path) }), { name: `Remove ${f.name}` })))),
    r.suggestions.slice(0, 3).map(f => h('div.line', { 'data-key': f.path }, h('div.side', h('div', h('p.soft', f.name), h('p.soft', `${f.path} · ${f.repos} projects`)), button('Add', `root-${f.path}`, set('add', f.path), { name: `Add ${f.name}` })))),
    leads('Add another', '', () => rootSheet(() => loadSettings()))))
}

/** What the chats, branches and commits of new tasks are called: a label or none, and the form of a branch's name. */
function namesPart() {
  const n = state.snapshot.naming
  if (!n) return null
  const set = async (what, o = {}) => {
    const result = await ask('settings.naming', what)
    if (result.ok) state.snapshot.naming = result.data
    if (!result.ok || o.said) toast(result.ok ? o.said : result.error, { bad: !result.ok })
    // Not over what has been typed since.
    if (result.ok) for (const key of Object.keys(what)) delete typed[`naming-${key}`]
    settings.names = null
    render()
    refresh()
  }
  // What the form would give, while it's typed: the machine says, as it knows what git takes.
  const preview = async text => {
    const mine = (settings.names = { text, note: null })
    await pause(300)
    if (settings.names !== mine) return
    const result = await ask('settings.naming', { branches: text, dry: true })
    if (settings.names !== mine) return
    mine.bad = !result.ok
    mine.note = result.ok ? `For example ${result.data.example.branch}` : result.error
    render()
  }
  typed['naming-label'] ??= n.label ?? ''
  typed['naming-branches'] ??= n.branches ?? ''
  const label = () => set({ label: typed['naming-label'] }, { said: 'Saved. It goes for new tasks.' })
  const branches = () => set({ branches: typed['naming-branches'] }, { said: 'Saved. It goes for new tasks.' })
  const now = settings.names
  return part('names', 'Names', null, h('div.group.rows',
    toggle('Label new tasks', Boolean(n.label), on => set({ label: on ? 'Afterhours' : null }), { hint: n.label ? `Chats and commits start with it, so you can tell them from your own: ${n.example.commit}. It shows on pull requests too.` : 'Off: chats, branches, commits and pull requests say nothing of Afterhours.' }),
    n.label && h('div.line', { 'data-key': 'label' }, h('div.side', field('naming-label', 'Label', { send: label }), button('Save', 'naming-label', label))),
    h('div.line', { 'data-key': 'branches' }, h('p', 'Branch names'),
      h('div.side', field('naming-branches', 'Form of a branch’s name', { placeholder: 'feature/{words}', plain: true, send: branches, input: preview }), button('Save', 'naming-branches', branches)),
      h('p', { class: `soft${now?.bad ? ' fail' : ''}`, role: 'status', 'data-key': 'example' }, now?.note ?? `For example ${n.example.branch}`),
      h('p.soft', { 'data-key': 'how' }, '{words} is the task, {user} your git name, {ticket} an ID like ABC-123 from the prompt. Empty: just the task.'))))
}

function powerPart(now) {
  const p = settings.power
  if (!p) return null
  const word = { mac: 'Mac', linux: 'computer', wsl: 'PC' }[p.kind ?? 'mac']
  // Shown as you set it until it's known to be so.
  const act = async (type, body, now = {}) => {
    settings.power = { ...p, ...now }
    render()
    const result = await ask(type, body)
    // A switch shows by itself that it's done.
    if (!result.ok || body.action === 'sleep') toast(result.ok ? result.text : result.error, { bad: !result.ok })
    await loadPower()
  }
  const lid = p.lidClosed
  const reach = p.reach
  const reachHint = reach && (!reach.on ? 'Awake whenever it’s plugged in, tasks or not, so your phone can always reach it.' : [reach.plugged === false && 'On battery now: it sleeps as usual until you plug it in.', reach.note].filter(Boolean).join(' '))
  const hours = p.awake ? String(p.awake.hours) : '0'
  const sleep = p.sleepWhenDone
  return part('power', `This ${word}`, null, h('div.group.rows',
    reach && toggle('Always reachable', reach.on, on => act('mac', { action: 'alwaysReachable', on }, { reach: { ...reach, on, note: null } }), { hint: reachHint || null }),
    toggle('Stay awake while tasks run', p.keepAwake, on => act('mac', { action: 'keepAwake', on }, { keepAwake: on })),
    lid?.ready && toggle('With the lid closed too', lid.on, on => act('mac', { action: 'lidClosed', on }, { lidClosed: { ...lid, on } }), { hint: lid.on ? lid.note || 'It may still sleep below 20% battery.' : null }),
    lid && !lid.ready && p.kind === 'mac' && h('div.line', { 'data-key': 'lid' }, h('p', 'With the lid closed too'), h('p.soft', 'The Mac asks for your password for this, once. In Terminal:'), h('div.command', h('code', 'cq awake lid on'), h('button.copy', { type: 'button', 'aria-label': 'Copy cq awake lid on' }, 'Copy'))),
    pick('Stay awake for', hours, [...new Set(['0', '1', '4', '12', hours])].sort((a, b) => a - b).map(n => [n, n === '0' ? 'Off' : `${n} hour${n === '1' ? '' : 's'}`]), n => act('command', { text: n === '0' ? 'awake stop' : `awake ${n}h` }, { awake: n === '0' ? null : { hours: Number(n), until: now + n * HOUR } }), { hint: p.awake ? `Until ${clock(p.awake.until, now)}, tasks or not.` : null }),
    toggle('Sleep once the queue is done', sleep.on, on => act('mac', { action: 'sleepWhenDone', on }, { sleepWhenDone: { on, waiting: null } }), { hint: sleep.on && sleep.waiting ? `Waiting for ${sleep.waiting}.` : null }),
    p.sleepDisabled && h('p.note.soft', { 'data-key': 'off' }, `Something else keeps this ${word} from sleeping.`),
    h('div.foot', { 'data-key': 'foot' }, button('Sleep now', 'sleep', () => act('mac', { action: 'sleep' }), { sure: running(state.snapshot).length > 0 ? 'Tasks pause until it wakes. Sleep?' : 'Put it to sleep?' }))))
}

/** Signing in, over whatever shows: from a task that waits for it, and from the notice on Tasks. */
async function signInSheet() {
  const mine = { title: 'Sign in to Claude', account: true, inside: () => accountRows() ?? h('p.note.soft', 'One moment…') }
  openSheet(mine)
  const now = await ask('account')
  const result = now.ok && !SWITCHING.includes(now.data.switch.stage) && !now.data.loggedIn ? await ask('account', { action: 'switch' }) : now
  if (result.ok) settings.account = result.data
  else toast(result.error, { bad: true })
  render()
}

function accountPart() {
  const rows = accountRows()
  return rows && part('account', 'Claude account', null, rows)
}

function accountRows() {
  const a = settings.account
  if (!a) return null
  const s = a.switch
  const act = (action, body = {}) => async () => {
    const result = await ask('account', { action, ...body })
    if (result.ok) settings.account = result.data
    else toast(result.error, { bad: true })
    render()
  }
  const enter = async () => {
    const code = (typed.code ?? '').trim()
    if (!code) return
    typed.code = ''
    await act('code', { code })()
  }
  const now = Date.now()
  const step = { waiting: `Signs in once #${s.job} is done. Nothing new starts meanwhile.`, starting: 'Asking Claude Code for its sign-in page…', checking: 'Signing in with that code…', failed: s.reason }[s.stage]
  return h('div.group.rows', h('div.line', { 'data-key': 'who' },
    h('div.side', h('div', h('p', a.loggedIn ? (a.email ?? 'Signed in') : 'Not signed in'), a.loggedIn && (a.plan || a.endsAt) && h('p.soft', [a.plan && sentence(a.plan), a.endsAt && `signed in until ${clock(a.endsAt, now)}`].filter(Boolean).join(' · '))),
      h('div.buttons', SWITCHING.includes(s.stage)
        ? button('Stop', 'account-stop', act('cancel'))
        : [button(a.loggedIn ? 'Switch' : 'Sign in', 'account-switch', act('switch')), a.loggedIn && button('Sign out', 'account-out', act('signout'), { sure: 'Tasks can’t run then. Sign out?' })])),
    step && h('p', { class: `soft${s.stage === 'failed' ? ' fail' : ''}`, role: 'status', 'data-key': 'step' }, step)),
    s.stage === 'link' && h('div.line', { 'data-key': 'link' }, s.reason && h('p.fail', { role: 'status', 'data-key': 'again' }, s.reason), h('p', h('a', { href: s.url, target: '_blank', rel: 'noreferrer' }, 'Open the sign-in page'), ' and sign in with the account you want. It then shows a code:'), h('div.side', field('code', 'The code', { plain: true, send: enter }), button('Sign in', 'account-code', enter, { kind: 'main' }))))
}

/** What you hear from Afterhours elsewhere: only where there's a bot, or an app. */
function tellsPart() {
  const s = state.snapshot
  const digest = s.digestAt !== undefined && Boolean(s.notify || s.relay)
  if (!s.notify && !digest) return null
  const level = async v => {
    s.notify = v
    await tell('command', { text: `notify ${v}` }, { said: '' })
    refresh()
  }
  const daily = async at => {
    s.digestAt = at
    await tell('settings.digest', { at }, { said: '' })
    refresh()
  }
  return part('tells', 'What you hear', null, h('div.group.rows',
    s.notify && pick('Telegram', s.notify, [['all', 'Everything'], ['important', 'What needs you, and endings'], ['off', 'Nothing']], level),
    digest && toggle('A digest every day', Boolean(s.digestAt), on => daily(on ? '21:00' : null)),
    digest && s.digestAt && h('label.pick', { 'data-key': 'digest-at' }, h('span', 'It comes at'), h('input.field', { type: 'time', value: s.digestAt, onchange: e => e.target.value && daily(e.target.value) }))))
}

function updatesPart() {
  const u = settings.update
  if (!u) return null
  const updating = UPDATING.includes(u.stage)
  const failed = u.stage === 'failed'
  const act = async body => {
    const result = await ask('update', body)
    if (result.ok) settings.update = result.data
    // That it's updating, and that the switch is on or off, shows by itself.
    if (!result.ok || (body.action === 'install' && !UPDATING.includes(result.data.stage))) toast(result.ok ? result.text : result.error, { bad: !result.ok })
    render()
  }
  const news = updating ? `Updating${u.latest ? ` to ${u.latest}` : ''}…` : failed ? `Not updated: ${u.error}.` : u.latest && `${u.latest} is out.`
  return part('updates', 'Updates', null, h('div.group.rows',
    h('div.line', { 'data-key': 'version' },
      h('div.side', h('div', h('p', `Version ${u.version}`), news && h('p', { class: `soft${failed ? ' fail' : ''}`, role: 'status', 'data-key': 'news' }, news)),
        !u.byHand && button(failed ? 'Try again' : 'Update now', 'update', () => act({ action: 'install' }), { kind: u.latest ? 'main' : null, disabled: updating })),
      u.byHand && u.latest && [h('p.soft', u.byHand.say), u.byHand.run && h('div.command', h('code', u.byHand.run), h('button.copy', { type: 'button', 'aria-label': 'Copy what updates it' }, 'Copy'))]),
    !u.byHand && toggle('Update by itself', u.auto, on => act({ action: 'auto', on }), { hint: 'When nothing runs or waits.' })))
}

// --- another project folder -------------------------------------------------------------------------

/** Looks through the whole computer for a folder where projects are, and has Claude work there. */
function rootSheet(done) {
  const at = { list: null, info: null, suggestions: [], error: '' }
  const look = async path => {
    const mine = ++looking
    const result = await ask('folders.roots', { browse: path })
    if (mine !== looking) return
    if (result.ok) Object.assign(at, { list: result.data.browse ?? [], info: result.data.browseInfo, suggestions: path ? [] : result.data.suggestions, error: '' })
    else at.error = result.error
    render()
  }
  const add = path => async () => {
    const result = await tell('folders.roots.set', { action: 'add', path })
    if (!result.ok) return
    settings.roots = result.data
    closeSheet(true)
    done(path)
  }
  openSheet({
    title: 'Add a project folder',
    inside: () => [
      at.info && h('ul.group', { 'data-key': 'here' }, h('li.line', h('div.side', h('div', h('p', at.info.label), h('p.soft', 'Claude may work in it, and in everything inside.')), h('div.buttons', at.info.parent !== null && h('button', { type: 'button', onclick: () => look(at.info.parent) }, 'Up'), at.info.canChoose && button('Use this one', 'root-here', add(at.info.path), { kind: 'main' }))))),
      at.error && h('p.note.fail', { 'data-key': 'error' }, at.error),
      at.suggestions.length > 0 && [h('h3.ideas', { 'data-key': 'found' }, 'Has projects in it'), h('ul.group', { 'data-key': 'suggestions' }, at.suggestions.map(f => h('li.line', { 'data-key': f.path }, h('div.side', h('div', h('p', f.name), h('p.soft', f.path)), button('Use this one', `root-${f.path}`, add(f.path))))))],
      at.list?.length > 0 && h('ul.group', { 'data-key': 'list' }, at.list.map(f => h('li', { 'data-key': f.path }, h('button.whole', { type: 'button', onclick: () => look(f.path) }, h('span', f.name), f.isRepo && h('span.soft', 'A git repo'), h('span.chevron', { 'aria-hidden': 'true' }, '›'))))),
      at.list?.length === 0 && h('p.note.soft', { 'data-key': 'none' }, 'No folders inside.'),
    ],
  })
  look('')
}
