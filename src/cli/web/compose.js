// A new task, a follow-up, or changing one that waits: the same choices, and only those that count.
// What you haven't touched follows the machine's defaults, so this and Settings never disagree.

const KEEP = 'cq-new'
/** What you chose, by draft: "new", "follow-12", "change-13". */
const chosen = { new: readKept() }
/** Each folder's conversations, for the ones that can go on. */
const chats = {}
/** Conversations you picked from all of them: a folder's list may not go back that far. */
const picked = {}
/** Whether a folder is a git repo, for the ones that have been listed. */
const repo = {}
/** How many files are on their way up, by draft. */
const adding = {}
/** The drafts whose choices show; sent, they're one row again. */
const spread = new Set()

function readKept() {
  try {
    return JSON.parse(sessionStorage.getItem(KEEP)) ?? {}
  } catch {
    return {}
  }
}

/** The folder you last had a task in. */
function lastFolder() {
  const [last] = [...running(state.snapshot), ...state.snapshot.queued, ...state.snapshot.recent].sort((a, b) => b.createdAt - a.createdAt)
  return last ? projectOf(last.folder) : null
}

/** A draft as it stands: where it starts from, with what you chose. */
function draftAt(key, job) {
  const now = Date.now()
  // A follow-up goes on as the task it follows did; where its conversation is open somewhere else, it takes it over.
  const follow = () => ({ ...newDraft(job, job.folder), chat: job.session, takeover: Boolean(chatsIn(job.folder).find(c => c.session === job.session)?.where) })
  const base = key === 'new' ? newDraft(state.snapshot.defaults, lastFolder()) : key.startsWith('change') ? draftOf(job, now) : follow()
  return settled({ ...base, ...chosen[key] }, state.snapshot, now)
}

function change(key, what) {
  chosen[key] = { ...chosen[key], ...what }
  if (key === 'new') {
    try {
      sessionStorage.setItem(KEEP, JSON.stringify(chosen.new))
    } catch {
      // It lasts as long as the page, then.
    }
  }
  render()
}

function dropDraft(key) {
  delete chosen[key]
  spread.delete(key)
  if (key === 'new') change('new', {})
}

/** Looks up a folder's conversations, for "Conversation"; again when a minute has passed. */
function chatsIn(folder) {
  const known = (chats[folder] ??= { at: 0, list: [], last: null })
  if (Date.now() - known.at > 60_000) {
    known.at = Date.now()
    ask('chats', { folder, limit: 15 }).then(r => {
      if (r.ok) {
        known.last = r.data.last ?? null
        // The last one can be older than the ones listed.
        known.list = known.last && !r.data.chats.some(c => c.session === known.last.session) ? [known.last, ...r.data.chats] : r.data.chats
      }
      render()
    })
  }
  return known.list
}

/** The conversation a draft goes on with, as far as it's known here. */
const chatOf = d => (d.chat && (chatsIn(d.folder).find(c => c.session === d.chat) ?? picked[d.chat])) || null

const modelOptions = chosenModel => modelChoices(state.snapshot.models ?? [], state.snapshot.modelNames, chosenModel).map(m => [m.model, m.label])
const effortOptions = EFFORTS.map(e => [e, effortLabel(e)])
const sayModel = model => modelName(model, state.snapshot.modelNames)

/** How it goes about it, with what, and what it may do: the rows Settings has too. */
function setupRows(d, set, o = {}) {
  const planned = plans(d)
  const pair = (name, model, effort, models, efforts, keys) => h('div.pick.two', { 'data-key': `p-${keys[0]}` }, h('span', name), list(`${name}: model`, model, models, v => set({ [keys[0]]: v })), list(`${name}: effort`, effort, efforts, v => set({ [keys[1]]: v })))
  return [
    pick('How', d.how, Object.entries(HOW).map(([k, w]) => [k, w.label]), how => set({ how }), { hint: HOW[d.how].hint }),
    d.how !== 'ask' && pick(o.permissions ?? 'Permissions', d.perm, Object.entries(PERMISSIONS).map(([k, w]) => [k, w.label]), perm => set({ perm }), { hint: sentence(PERMISSIONS[d.perm].hint) }),
    pair(planned ? 'Plan with' : 'Model', d.model, d.effort, modelOptions(d.model), effortOptions, ['model', 'effort']),
    planned && pair('Work with', d.workModel === d.model ? '' : d.workModel, d.workEffort === d.effort ? '' : d.workEffort, [['', 'Same model'], ...modelOptions(d.workModel || null).filter(([m]) => m !== d.model)], [['', 'Same effort'], ...effortOptions.filter(([e]) => e !== d.effort)], ['workModel', 'workEffort']),
  ]
}

const sentence = text => text[0].toUpperCase() + text.slice(1)

function startRows(d, set, key) {
  const now = Date.now()
  const reset = resetOf(state.snapshot, now)
  const ahead = [...running(state.snapshot), ...state.snapshot.queued].filter(j => key !== `change-${j.id}`)
  const time = kind => `${{ hour: 'In an hour', tonight: 'Tonight', morning: 'In the morning' }[kind]}, ${clock(START[kind](now), now)}`
  const options = [
    ['now', 'Now'],
    ...(key.startsWith('change') ? [] : [['next', 'Next, before the others']]),
    ...Object.keys(START).map(k => [k, time(k)]),
    ...(reset ? [['reset', `At the limit reset, ${clock(reset, now)}`]] : []),
    ['at', 'At a time…'],
    ['daily', 'Every day at…'],
    ...ahead.map(j => [`after ${j.id}`, `After #${j.id} ${titleOf(j).slice(0, 40)}`]),
  ]
  const begin = start => {
    if (start.startsWith('after ')) return set({ start: 'after', after: Number(start.slice(6)) })
    set({ start, ...(start === 'at' && !d.at ? { at: localTime(Math.ceil((now + HOUR) / (HOUR / 4)) * (HOUR / 4)) } : {}) })
  }
  const own = (type, name, value) => h('label.pick', { 'data-key': `t-${name}` }, h('span', type === 'time' ? 'Time' : 'Date and time'), h('input.field', { type, value, min: type === 'time' ? null : localTime(now), oninput: e => set({ [name]: e.target.value }) }))
  return [
    pick('Starts', d.start === 'after' ? `after ${d.after}` : d.start, options, begin, d.start === 'after' ? { hint: `Once #${d.after} has finished well. If it fails, this one doesn’t run.` } : {}),
    d.start === 'at' && own('datetime-local', 'at', d.at),
    d.start === 'daily' && [own('time', 'daily', d.daily), document.body.dataset.tunnel !== undefined && h('p.soft', { 'data-key': 'zone' }, `On ${state.snapshot.machine.name}’s clock.`)],
    pick('Time limit', d.limit, [...new Set([...LIMITS, d.limit])].sort((a, b) => a - b).map(m => [m, m ? limitText(m) : 'None']), v => set({ limit: Number(v) }), d.limit ? { hint: 'It pauses after that much work, and you can let it go on.' } : {}),
  ]
}

/** What to call the conversation it starts. */
function nameRow(d, set) {
  return h('label.pick', { 'data-key': 'name' }, h('span', 'Name'), h('input.field', { type: 'text', maxlength: 120, autocomplete: 'off', placeholder: 'Claude picks one', value: d.name, oninput: e => set({ name: e.target.value }) }))
}

/** Gives a conversation another name. */
function renameSheet(chat, folder) {
  typed.rename = chat.title
  const save = async () => {
    const title = typed.rename.trim()
    if (!title) return
    const result = await tell('chat.rename', { session: chat.session, title }, { said: 'Renamed.' })
    if (!result.ok) return
    chat.title = title
    if (picked[chat.session]) picked[chat.session].title = title
    // Looked up again the next time it's shown.
    if (chats[folder]) chats[folder].at = 0
    closeSheet(true)
    refresh()
  }
  openSheet({ title: 'Rename the conversation', inside: () => h('div.group.rows', h('div.side.line', field('rename', 'Its name', { first: true, send: save }), button('Save', 'rename-save', save, { kind: 'main' }))) })
}

let seeking = 0

/** All your conversations, whatever folder they're in, to go on with one: found by name or by what was said last. */
function chatSheet(choose) {
  const at = { list: null, more: false, page: 0, query: '', error: '' }
  typed.chat = ''
  const load = async (query, page = 0) => {
    const mine = ++seeking
    const result = await ask('chats', { page, limit: 20, ...(query ? { query } : {}) })
    if (mine !== seeking) return
    if (!result.ok) Object.assign(at, { error: result.error })
    else {
      const before = page > 0 ? at.list : []
      const fresh = result.data.chats.filter(c => !before.some(b => b.session === c.session))
      Object.assign(at, { list: [...before, ...fresh], more: result.data.more, page, query, error: '' })
    }
    render()
  }
  let wait = 0
  const search = text => {
    clearTimeout(wait)
    wait = setTimeout(() => load(text.trim()), 200)
  }
  openSheet({
    title: 'All conversations',
    inside: () => {
      const now = Date.now()
      return [
        h('div.search', { 'data-key': 'search' }, field('chat', 'Search by name, folder or what was said last', { first: true, input: search })),
        at.error && h('p.note.fail', { 'data-key': 'error' }, at.error),
        !at.list && !at.error && h('p.note.soft', { 'data-key': 'wait' }, 'Looking…'),
        at.list?.length > 0 && h('ul.group', { 'data-key': 'all' }, at.list.map(c => h('li.line', { 'data-key': c.session }, h('button.entry', { type: 'button', onclick: () => {
          closeSheet(true)
          choose(c)
        } }, h('span', c.title), h('span.soft', [baseName(folderOf(c)), `${duration(now - c.updatedAt)} ago`, c.running ? 'running' : c.where && `open in ${c.where}`].filter(Boolean).join(' · ')))))),
        at.list?.length === 0 && h('p.note.soft', { 'data-key': 'none' }, at.query ? 'No conversation has those words.' : 'No conversations yet.'),
        at.more && h('p.note', { 'data-key': 'more' }, h('button.plain', { type: 'button', onclick: () => load(at.query, at.page + 1) }, 'Show more')),
      ]
    },
  })
  load('')
}

const ANOTHER = 'another'

function chatRows(d, set) {
  const known = d.folder ? chatsIn(d.folder) : []
  const chat = chatOf(d)
  const other = chat && !known.some(c => c.session === chat.session)
  const choose = v => {
    if (v !== ANOTHER) return set({ chat: v, takeover: Boolean(known.find(c => c.session === v)?.where) })
    // It goes on in its own folder.
    chatSheet(c => {
      picked[c.session] = c
      set({ folder: folderOf(c), chat: c.session, takeover: Boolean(c.where) })
    })
  }
  const now = Date.now()
  const branches = d.how !== 'ask' && !d.chat && repo[d.folder] !== false
  return [
    d.fixed ? null : pick('Conversation', d.chat, [['', 'New'], ...chatChoices(known, chats[d.folder]?.last, now), ...(d.chat && !chat ? [[d.chat, 'The one you chose']] : other ? chatChoices([chat], null, now) : []), [ANOTHER, 'Another one…']], choose),
    !d.chat && nameRow(d, set),
    chat && leads('Rename it', d.fixed ? chat.title : '', () => renameSheet(chat, d.folder)),
    chat?.where && toggle('Take it over', d.takeover, async on => set({ takeover: on }), { hint: `It’s open in ${chat.where}. ${d.takeover ? 'It’s closed there when this starts.' : 'This waits until you close it there.'}` }),
    branches && toggle('On its own branch', d.isolate, async on => set({ isolate: on }), { hint: d.isolate ? null : 'It works in the folder itself, on the branch you have there.' }),
  ]
}

// --- files ------------------------------------------------------------------------------------------

const base64 = file => new Promise((done, failed) => {
  const reader = new FileReader()
  reader.onload = () => done(reader.result.slice(reader.result.indexOf(',') + 1))
  reader.onerror = () => failed(reader.error)
  reader.readAsDataURL(file)
})

/** Screenshots and files for a task: they go up at once, and it's sent with where they are. */
async function addFiles(key, files, job) {
  for (const file of files) {
    if (draftAt(key, job).files.length + (adding[key] ?? 0) >= 10) return toast('A task can have up to 10 files.', { bad: true })
    if (file.size > 5 * 1024 * 1024) {
      toast(`${file.name} is bigger than 5 MB.`, { bad: true })
      continue
    }
    adding[key] = (adding[key] ?? 0) + 1
    render()
    try {
      const result = await ask('upload', { name: file.name || 'screenshot.png', data: await base64(file) })
      if (result.ok) change(key, { files: [...draftAt(key, job).files, { name: file.name || 'Screenshot', path: result.data.path }] })
      else toast(result.error, { bad: true })
    } catch {
      toast(`${file.name} can’t be read. Is it a folder?`, { bad: true })
    }
    adding[key]--
    render()
  }
}

// --- the whole of it --------------------------------------------------------------------------------

/** Nobody is signed in to Claude here: tasks can be sent, and wait for that. */
const signedOut = () => state.snapshot.signIn?.signedIn === false

/** A task to write. `o.send`: what its button does, `o.job`: the one it follows or changes. */
function compose(key, o) {
  const d = { ...draftAt(key, o.job), fixed: key !== 'new' }
  const set = what => change(key, what)
  const why = missing(d, Date.now())
  const waiting = Boolean(adding[key])
  const open = spread.has(key)
  const send = async () => {
    const now = draftAt(key, o.job)
    const no = missing(now, Date.now())
    if (no || adding[key]) return no && toast(no, { bad: true })
    await o.send(now)
  }
  const files = e => [...(e.clipboardData ?? e.dataTransfer).files]
  const changing = key.startsWith('change')
  const over = on => e => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    e.currentTarget.classList.toggle('over', on)
  }
  const drop = e => {
    if (files(e).length === 0) return
    e.preventDefault()
    e.currentTarget.classList.remove('over')
    addFiles(key, files(e), o.job)
  }
  const goesOn = chatOf(d)
  const where = goesOn?.where
  const summary = [
    setupOf({ ...optionsOf(d, 0), prompt: '' }, state.snapshot.modelNames),
    d.fixed || !d.chat ? '' : `Goes on with “${(goesOn?.title ?? 'a conversation').slice(0, 60)}”`,
    !d.chat && d.name.trim() ? `Called “${d.name.trim().slice(0, 60)}”` : '',
    where ? (d.takeover ? `Takes it over from ${where}` : `Waits until it’s closed in ${where}`) : '',
    { now: '', next: 'Next', at: d.at && clock(new Date(d.at).getTime(), Date.now()), daily: `Every day at ${d.daily}`, after: `After #${d.after}`, reset: 'At the limit reset' }[d.start] ?? clock(START[d.start](Date.now()), Date.now()),
    d.limit ? `Up to ${limitText(d.limit)}` : '',
  ].filter(Boolean).join(' · ')
  return h('div.group.compose', { 'data-key': `c-${key}`, ...(changing ? {} : { onpaste: e => files(e).length > 0 && drop(e), ondragover: over(true), ondragleave: over(false), ondrop: drop }) },
    h('textarea', {
      'data-key': 'prompt', 'aria-label': o.ask, placeholder: o.ask, rows: 3, autofocus: changing, value: d.prompt,
      oninput: e => set({ prompt: e.target.value }),
      onkeydown: e => {
        if (e.key !== 'Enter' || (!e.metaKey && !e.ctrlKey)) return
        e.preventDefault()
        e.currentTarget.parentNode.querySelector('.foot .main').click()
      },
    }),
    (d.files.length > 0 || waiting) && h('ul.files', { 'data-key': 'files' },
      d.files.map(f => h('li', { 'data-key': f.path }, h('span', f.name), h('button', { type: 'button', 'aria-label': `Remove ${f.name}`, onclick: () => set({ files: draftAt(key, o.job).files.filter(x => x.path !== f.path) }) }, '✕'))),
      waiting && h('li', { 'data-key': 'adding' }, h('span', 'Adding…'))),
    !d.fixed && leads('Folder', d.folder ? folderName(d.folder) : 'Pick one', () => folderSheet(folder => set({ folder, chat: '', takeover: false }))),
    h('div.choices', { 'data-key': 'choices' },
      h('button.whole', { type: 'button', 'aria-expanded': String(open), onclick: () => (open ? spread.delete(key) : spread.add(key), render()) }, h('span', summary), h('span.chevron', { 'aria-hidden': 'true' }, '›')),
      open && h('div.rows', { 'data-key': 'rows' }, setupRows(d, set), changing ? !d.chat && nameRow(d, set) : chatRows(d, set), startRows(d, set, key))),
    h('div.foot', { 'data-key': 'foot' },
      !changing && [
        h('input', { type: 'file', multiple: true, hidden: true, 'data-key': 'file', onchange: e => (addFiles(key, [...e.target.files], o.job), (e.target.value = '')) }),
        h('button', { type: 'button', 'data-key': 'attach', onclick: e => e.currentTarget.parentNode.querySelector('input').click() }, 'Attach files'),
      ],
      h('span.soft', { 'data-key': 'why' }, d.prompt.trim() && why ? why : signedOut() ? 'Starts once you sign in to Claude' : ''),
      button(o.label, `send-${key}`, send, { kind: 'main', disabled: Boolean(why) || waiting })),
  )
}

/** "shop", with the folder it's in when that says more: "nacho/web". */
function folderName(path) {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts.slice(-2).join('/') || path
}

const takeOut = id => () => tell('job', { action: 'remove', job: id })

/** Queues a task and says so, with a way back. Its number, or 0 when that didn't work. */
async function queue(key, d) {
  const result = await tell('queue', { folder: d.folder, prompt: d.prompt, options: optionsOf(d, Date.now()) }, { undo: r => takeOut(r.data.job.id) })
  if (!result.ok) return 0
  dropDraft(key)
  if (key === 'new') change('new', { folder: d.folder })
  delete chats[d.folder]
  return result.data.job.id
}

// --- picking a folder -------------------------------------------------------------------------------

let looking = 0

/** The folders for a task: the ones you used, a search, or a look inside. */
function folderSheet(picked) {
  /** `query`: what the hits are for. `trail`: the folders you went into, to go back one at a time. */
  const at = { hits: null, query: '', trail: [], error: '' }
  /** The ones it opens with: used lately, and the project folders. */
  let known = []
  typed.folder = ''
  const load = async (query, trail = []) => {
    const mine = ++looking
    const parent = trail.at(-1)
    const result = await ask('folders', { query, ...(parent ? { parent } : {}) })
    if (mine !== looking) return
    const hits = result.data ?? []
    for (const f of hits) repo[f.path] = Boolean(f.isRepo)
    if (!query && !parent) known = hits
    // A search looks inside the project folders: one of them may be the project itself.
    if (query) hits.push(...alsoNamed(query, known, hits))
    // Nothing used yet and one project folder: what's in it is all there is to pick from.
    if (!query && !parent && hits.length === 1 && hits[0].group === 'root') return load('', [hits[0].path])
    Object.assign(at, { hits, query, trail, error: result.ok ? '' : result.error })
    render()
  }
  let wait = 0
  const search = text => {
    clearTimeout(wait)
    wait = setTimeout(() => load(text.trim()), 150)
  }
  const inside = path => {
    typed.folder = ''
    load('', [...at.trail, path])
  }
  const choose = path => {
    closeSheet(true)
    picked(path)
  }
  /** `path`: whether each says where it is. */
  const rows = (name, hits, path = true) => hits.length > 0 && [
    name && h('h3.ideas', { 'data-key': `n-${name}` }, name),
    h('ul.group', { 'data-key': `g-${name}` }, hits.map(f => h('li.line', { 'data-key': f.path }, h('div.side',
      h('button.entry', { type: 'button', onclick: () => (f.group === 'root' ? inside(f.path) : choose(f.path)) }, h('span', f.name), path && h('span.soft', f.group === 'root' ? 'Look inside' : f.rel ?? f.path)),
      f.group !== 'root' && f.hasChildren && h('button.square', { type: 'button', 'aria-label': `Look inside ${f.name}`, onclick: () => inside(f.path) }, '›'))))),
  ]
  /** Picks the first one found for what's typed: the list may still be the one from before the last letters. */
  const enter = async () => {
    const text = typed.folder.trim()
    if (!text) return
    clearTimeout(wait)
    if (at.query !== text) await load(text)
    const first = at.query === text && at.hits.find(f => f.group !== 'root')
    if (first && sheet === mine) choose(first.path)
  }
  const mine = {
    title: 'Folder',
    inside: () => {
      const here = at.trail.at(-1)
      return [h('div.search', { 'data-key': 'search' }, field('folder', 'Search your project folders', { plain: true, first: true, input: search, send: enter })),
      here && h('ul.group', { 'data-key': 'here' }, h('li.line', h('div.side', h('div', h('p', baseName(here)), h('p.soft', here)), h('div.buttons', at.trail.length > 1 && h('button', { type: 'button', onclick: () => load('', at.trail.slice(0, -1)) }, 'Back'), h('button', { type: 'button', onclick: () => choose(here) }, 'Use this one'))))),
      at.error && h('p.note.fail', at.error),
      at.hits && (here
        ? rows('', at.hits, false)
        : typed.folder.trim()
          ? rows('', at.hits)
          : [rows('Lately', at.hits.filter(f => f.group === 'recent')), rows('Project folders', at.hits.filter(f => f.group === 'root'))]),
      at.hits?.length === 0 && !at.error && h('p.note.soft', { 'data-key': 'none' }, here ? 'No folders inside.' : 'Nothing by that name in your project folders.'),
      h('p.note', { 'data-key': 'other' }, h('button.plain', { type: 'button', onclick: () => rootSheet(path => picked(path)) }, 'It’s somewhere else…'))]
    },
  }
  openSheet(mine)
  load('')
}
