// What the page works out before anything is drawn: which choices count for a task, what's sent, what
// waits for you, which buttons a task gets, and Claude's Markdown and git's diffs as plain data.
// Nothing here touches the page, so the tests run it as it is. The words and the few functions it
// shares with the rest of Afterhours (HOW, PERMISSIONS, duration, nextClock…) come from web-page.ts.

const HOUR = 3_600_000

// --- words ------------------------------------------------------------------------------------------

/** The last part of a path, on any system: "shop". */
function baseName(path) {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

/** The project a folder is of. A task on its own branch works in a copy inside it, and so does what follows it. */
function projectOf(path) {
  return path.replace(/[\\/]\.claude[\\/]worktrees[\\/][^\\/]+/, '')
}

/** The folders in `known` that a search for `query` missed, by name. */
function alsoNamed(query, known, hits) {
  const seen = new Set(hits.map(f => f.path))
  return known.filter(f => f.name.toLowerCase().includes(query.toLowerCase()) && !seen.has(f.path) && seen.add(f.path)).map(({ group, ...f }) => f)
}

/** Where a task works, in a word: "shop". */
function placeOf(job) {
  return baseName(projectOf(job.folder))
}

/** "2:05 PM" today, "Tue 2:05 PM" within a week, else with the date: as this browser writes them. */
function clock(ms, now) {
  const at = new Date(ms)
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (at.toDateString() === new Date(now).toDateString()) return time
  const near = Math.abs(ms - now) < 6 * 24 * HOUR
  return `${at.toLocaleDateString([], near ? { weekday: 'short' } : { month: 'short', day: 'numeric' })} ${time}`
}

/** What a task is about. A chain reaction's says it in its first line; the rest tells Claude how to go about it. */
function titleOf(job) {
  return inChain(job) ? job.prompt.split('\n', 1)[0] : job.prompt
}

/** What a task's conversation is called, where that says more than the task's own words. */
function chatNameOf(job) {
  return job.chatTitle && !inChain(job) && job.chatTitle !== job.prompt.trim() ? job.chatTitle : null
}

/** The project a conversation belongs to: one on a task's own branch ran in a copy of it. */
function folderOf(chat) {
  return chat.project ?? chat.folder
}

function inChain(job) {
  return CHAINS.includes(job.source)
}

function modelName(model, names) {
  return names?.[model] ?? labelFromId(model)
}

function howOf(job) {
  return job.mode === 'plan' ? 'ask' : job.review ? 'review' : job.plan ? 'plan' : 'none'
}

function permissionOf(job) {
  return Object.keys(PERMISSIONS).find(k => PERMISSIONS[k].execMode === job.mode) ?? 'auto'
}

/** How a task runs, in a line: "Plan first · Auto · Opus 5.6, High → Sonnet 5.6, Low". */
function setupOf(job, names) {
  const how = howOf(job)
  const both = (model, effort) => `${modelName(model, names)}, ${effortLabel(effort)}`
  const model = both(job.model, job.effort)
  const work = job.plan ? both(job.workModel || job.model, job.workEffort || job.effort) : model
  return [HOW[how].summary, how === 'ask' ? '' : PERMISSIONS[permissionOf(job)].label, work === model ? model : `${model} → ${work}`].filter(Boolean).join(' · ')
}

function timeOfDay(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/** What a waiting task waits for; empty when it starts as soon as it may. `out`: Claude is signed out here. */
function waitsFor(job, now, out = false) {
  const later = job.notBefore && job.notBefore > now
  return [
    job.editing ? 'being changed' : job.onHold ? 'on hold' : '',
    job.afterJob ? `after #${job.afterJob}` : job.waitsFor ? `after #${job.waitsFor}, in the same project` : '',
    typeof job.repeatDaily === 'number' ? `every day at ${timeOfDay(job.repeatDaily)}` : later ? `not before ${clock(job.notBefore, now)}` : '',
    out ? 'starts once you sign in to Claude' : '',
  ].filter(Boolean).join(' · ')
}

function phaseOf(job) {
  if (job.status === 'held') return job.holdReason === 'conflict' ? 'waiting for its conversation' : `paused: ${job.holdReason ?? 'needs you'}`
  if (job.stalled) return 'not moving'
  if (job.waiting) return 'done, but still open'
  return { launching: 'starting', planning: 'planning', limited: 'waiting for the limit reset', finishing: 'wrapping up' }[job.phase] ?? 'working'
}

/** How a finished task ended: "Done in 4m". One that never ran was taken out of the queue, or waited for one that failed. */
function endOf(job) {
  if (!job.startedAt) return job.status === 'cancelled' ? 'Not started' : 'Failed'
  const took = job.finishedAt ? duration(job.finishedAt - job.startedAt) : ''
  return `${{ done: 'Done', failed: 'Failed', cancelled: 'Stopped' }[job.status] ?? ''}${took && ` ${job.status === 'done' ? 'in' : 'after'} ${took}`}`
}

/** "30 min", "2 h". */
function limitText(minutes) {
  return minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`
}

// --- models -----------------------------------------------------------------------------------------

/**
 * The models to pick from: each family together, its newest first. "opus" and a pinned
 * "claude-opus-5-6" can be the same version: that shows once, as the one that's chosen.
 */
function modelChoices(models, names, chosen) {
  const all = [...new Set([...models, chosen].filter(Boolean))].map(model => ({ model, label: modelName(model, names) }))
  const once = all.filter(m => {
    const same = all.filter(o => o.label === m.label)
    return m === (same.find(o => o.model === chosen) ?? same[0])
  })
  const family = m => m.label.split(' ')[0]
  // The order they're offered in, whichever name a version goes by.
  const order = [...new Set(all.map(family))]
  return once.sort((a, b) => order.indexOf(family(a)) - order.indexOf(family(b)) || b.label.localeCompare(a.label, 'en', { numeric: true }))
}

// --- a new task -------------------------------------------------------------------------------------

/** When a task starts, for the choices that are a time from now. */
const START = { hour: now => now + HOUR, tonight: now => nextClock(now, 23), morning: now => nextClock(now, 7) }
const LIMITS = [0, 30, 60, 120, 240]

/** A task to fill in: the machine's defaults, in `folder`. */
function newDraft(defaults, folder = null) {
  const d = defaults ?? { plan: true, review: false, mode: 'auto', model: 'opus', effort: 'high', isolate: true }
  return {
    prompt: '', files: [], folder, how: howOf(d), perm: permissionOf(d),
    model: d.model, effort: d.effort, workModel: d.workModel ?? '', workEffort: d.workEffort ?? '',
    chat: '', name: '', takeover: false, isolate: d.isolate,
    start: 'now', at: '', daily: '09:00', after: 0, limit: 0,
  }
}

/** A waiting task's choices, to change them. */
function draftOf(job, now) {
  const start = typeof job.repeatDaily === 'number' ? 'daily' : job.afterJob ? 'after' : job.notBefore && job.notBefore > now ? 'at' : 'now'
  return {
    ...newDraft(job, job.folder),
    prompt: job.prompt, chat: job.session ?? '', name: job.name ?? '', start,
    at: start === 'at' ? localTime(job.notBefore) : '',
    daily: start === 'daily' ? timeOfDay(job.repeatDaily) : '09:00',
    after: job.afterJob ?? 0, limit: job.maxMinutes ?? 0,
  }
}

/** A moment as a date and time field takes it, in this browser's time. */
function localTime(ms) {
  const d = new Date(ms)
  const two = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`
}

/** When the 5-hour limit resets, while that's known and still ahead. */
function resetOf(snapshot, now) {
  const at = snapshot.limits.fiveHour?.resetsAt
  return at && at > now ? at : null
}

/** Drops what can't be any more: a start after a task that has ended, a reset that has been. */
function settled(draft, snapshot, now) {
  const ahead = [...running(snapshot), ...snapshot.queued]
  if (draft.start === 'after' && !ahead.some(j => j.id === draft.after)) return { ...draft, start: 'now', after: 0 }
  if (draft.start === 'reset' && !resetOf(snapshot, now)) return { ...draft, start: 'now' }
  return draft
}

/** Whether it plans first, and so has a second model and effort for the work. */
function plans(draft) {
  return draft.how === 'plan' || draft.how === 'review'
}

/** Why it can't be sent yet; null when it can. */
function missing(draft, now) {
  if (!draft.prompt.trim()) return 'Say what Claude should do.'
  if (!draft.folder) return 'Pick a folder.'
  if (draft.start === 'at' && !(new Date(draft.at).getTime() > now)) return 'Pick a time that’s still to come.'
  if (draft.start === 'daily' && !/^\d\d:\d\d$/.test(draft.daily)) return 'Pick a time of day.'
  return null
}

/** The options a task is sent with: only the choices that count for it. `changing`: one that waits already. */
function optionsOf(draft, now, changing = false) {
  const o = {
    plan: plans(draft), review: draft.how === 'review',
    mode: draft.how === 'ask' ? 'plan' : PERMISSIONS[draft.perm].execMode,
    model: draft.model, effort: draft.effort,
  }
  // Said even when they're the same as the plan's: left out, a task that waits would keep its old ones.
  if (o.plan) Object.assign(o, { workModel: draft.workModel || draft.model, workEffort: draft.workEffort || draft.effort })
  if (draft.limit) o.maxMinutes = draft.limit
  if (START[draft.start]) o.notBefore = START[draft.start](now)
  else if (draft.start === 'at') o.notBefore = new Date(draft.at).getTime()
  else if (draft.start === 'reset') o.atReset = true
  else if (draft.start === 'after') o.afterJob = draft.after
  else if (draft.start === 'daily') o.repeatDaily = Number(draft.daily.slice(0, 2)) * 60 + Number(draft.daily.slice(3))
  if (!draft.chat && draft.how !== 'ask') o.isolate = draft.isolate
  if (!draft.chat && (draft.name.trim() || changing)) o.name = draft.name.trim()
  if (changing) return { ...o, schedule: true }
  if (draft.start === 'next') o.front = true
  if (draft.files.length > 0) o.attachments = draft.files.map(f => f.path)
  if (!draft.chat) return { ...o, isolate: o.isolate ?? false, policy: 'new' }
  return { ...o, policy: 'session', session: draft.chat, ...(draft.takeover ? { takeover: true } : {}) }
}

/** Has a task that only answered do what it proposed: in the same conversation, the way this machine usually works. */
function goAhead(job, defaults) {
  const d = defaults ?? { plan: false, review: false, mode: 'auto' }
  return {
    folder: job.folder,
    prompt: 'Go ahead and do what you proposed.',
    options: {
      policy: 'session', session: job.session, model: job.model, effort: job.effort,
      plan: d.plan, review: d.review, mode: d.mode === 'plan' ? 'auto' : d.mode, isolate: false, front: true,
    },
  }
}

/** The words for "default", which sets what new tasks start with. */
function defaultsOf(draft) {
  const perm = { auto: 'auto', edits: 'edits', yolo: 'yolo' }[draft.perm]
  const mode = { plan: `plan+${perm}`, review: `review+${perm}`, none: perm, ask: 'ask' }[draft.how]
  const pair = (one, other) => (plans(draft) && other && other !== one ? `${one}>${other}` : one)
  return `default ${mode} ${pair(draft.model, draft.workModel)} ${pair(draft.effort, draft.workEffort)}`
}

// --- what runs, and what waits for you --------------------------------------------------------------

/** It paused because Claude is signed out here: signing in is all that helps, and then it goes on by itself. */
function waitsForSignIn(job) {
  return job.status === 'held' && /^Claude (is signed out on this machine$|stopped with "authentication_failed")/.test(job.holdReason ?? '')
}

/** The conversations a task in a folder can go on with, as [id, words]: the last one first, which says it is. */
function chatChoices(list, last, now) {
  const words = c => `${c.title.slice(0, 60)} · ${duration(now - c.updatedAt)} ago`
  return [...(last ? [[last.session, `Last: ${words(last)}`]] : []), ...list.filter(c => c.session !== last?.session).map(c => [c.session, words(c)])]
}

function running(snapshot) {
  return snapshot.running ?? (snapshot.active ? [snapshot.active] : [])
}

/** What only you can settle, the longest-waiting first: requests, tasks that paused or don't move, chain reactions that ask. */
function needsYou(snapshot) {
  const jobs = running(snapshot)
  const asked = new Set(snapshot.approvals.map(a => a.job))
  return [
    ...snapshot.approvals.map(a => ({ kind: a.prompt ? 'prompt' : a.kind, key: a.code, at: a.createdAt, approval: a, job: jobs.find(j => j.id === a.job) ?? null })),
    ...jobs.filter(j => !asked.has(j.id) && (j.status === 'held' || j.stalled)).map(j => ({ kind: j.status === 'held' ? 'held' : 'stalled', key: `job-${j.id}`, at: j.stalled?.since ?? j.startedAt ?? j.createdAt, job: j })),
    ...(snapshot.chains ?? []).filter(c => c.ask).map(c => ({ kind: 'chain', key: `chain-${c.id}-${c.round}`, at: c.startedAt, chain: c })),
  ].sort((a, b) => a.at - b.at)
}

/**
 * What can be done with a running task, the usual one first. `sure`: it asks once more. `asked`: a
 * menu in its terminal waits for an answer, and only that gets it going again.
 */
function runningActions(job, asked = false) {
  const kill = { do: 'kill', label: 'Kill', sure: 'Kill it?' }
  if (asked) return [kill]
  if (job.status === 'held' && job.holdReason === 'conflict') return [{ do: 'takeover', label: 'Take over' }, { do: 'fork', label: 'Use a copy' }, kill]
  if (waitsForSignIn(job)) return [{ do: 'signin', label: 'Sign in' }, kill]
  if (job.status === 'held') return [{ do: 'go', label: 'Continue' }, kill]
  if (job.stalled) return [{ do: 'retry', label: 'Retry' }, kill]
  if (job.phase === 'limited') return [{ do: 'continue', label: 'Continue now' }, kill]
  if (job.waiting) return [{ do: 'finish', label: 'Finish now' }, kill]
  return [{ do: 'stop', label: 'Stop', said: `Stopped #${job.id}.` }, kill]
}

/** Why a finished task has no answer. What was done on this page is said to you, not of "this computer". */
function whyEnded(job) {
  if (job.error) return job.error === 'Killed by this computer' ? 'You killed it.' : job.error
  return job.status === 'failed' ? 'It failed.' : job.startedAt ? 'You stopped it.' : 'You took it out of the queue.'
}

/** What can be done with a finished one. */
function finishedActions(job) {
  const open = job.branch && !job.branchNote
  const pullRequest = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(job.branchNote ?? '') ? job.branchNote : null
  return {
    retry: job.status === 'failed' || (job.status === 'cancelled' && Boolean(job.error)),
    // It only answered: one press has it do what it proposed.
    doIt: job.status === 'done' && howOf(job) === 'ask' && Boolean(job.session),
    // Merged or thrown away, the branch is gone, and with it the place where the conversation was.
    followUp: Boolean(job.session) && Boolean(!job.branchNote || pullRequest),
    settle: Boolean(open),
    pullRequest,
  }
}

/** The usage limits as rows: how much is used, until when, and whether the reading is an old one. */
function limitRows(limits, now) {
  const row = (label, w) => (typeof w?.usedPct === 'number' ? [{ label, pct: Math.max(0, Math.min(100, Math.round(w.usedPct))), resets: w.resetsAt && w.resetsAt > now ? w.resetsAt : null }] : [])
  return {
    rows: [...row('5 hours', limits.fiveHour), ...row('Week', limits.sevenDay)],
    models: Object.entries(limits.models ?? {}).filter(([, until]) => until > now).map(([family, until]) => ({ label: labelFromId(family), until })),
    blocked: limits.blockedUntil && limits.blockedUntil > now ? limits.blockedUntil : null,
    asOf: limits.updatedAt && now - limits.updatedAt > HOUR / 2 ? limits.updatedAt : null,
  }
}

/** Limit resets nobody has used yet: "1 weekly limit reset, to use by Jan 5". Empty when none is known. */
function heldOf(limits, now) {
  const held = (limits.resets ?? []).filter(r => !r.untilAt || r.untilAt > now)
  return held.map(r => `${heldLabel(r)}${r.until ? `, to use by ${r.until}` : ''}`).join(', and ')
}

/** What an uncontrolled chain reaction leaves of the weekly limit, as [percent, words]: yours is always there. */
function keepChoices(keep) {
  return [...new Set([...CHAIN_KEEPS, keep])].sort((a, b) => a - b).map(n => [n, n === 0 ? 'Use all of it' : `Keep ${n}%`])
}

/** What a chain reaction does if nobody answers, and when. */
function withoutAnswer(chain, now) {
  const next = chain.ask.kind === 'next'
  const what = next ? 'it’s built too' : chain.kind !== 'controlled' ? 'the first is built' : chain.ideas.length === 1 ? 'it’s built' : 'they’re all built'
  if (chain.ask.until === null) return `The queue is paused, so there’s no hurry. After that, without an answer, ${what}.`
  return `Without an answer ${what} ${next && chain.stage === 'building' && chain.ask.until <= now ? 'after this one' : `at ${clock(chain.ask.until, now)}`}.`
}

// --- Claude's Markdown ------------------------------------------------------------------------------

const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const FENCE = /^(\s*)(`{3,}|~{3,})/
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const TABLE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/
const indentOf = line => line.length - line.trimStart().length
/** Quotes and lists inside each other, at most: beyond that it's text. */
const DEEPEST = 12

/**
 * Markdown as [tag, ...what's in it], text as strings. The page makes an element of each, so whatever
 * Claude writes stays text: HTML in it isn't HTML here, and only http(s) links are links.
 */
function markdown(text) {
  return blocks(text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'))
}

function blocks(lines, depth = 0) {
  if (depth > DEEPEST) return [['p', lines.join('\n').trim()]]
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const fence = FENCE.exec(line)
    const heading = HEADING.exec(line)
    if (!line.trim()) i++
    else if (fence) {
      const code = []
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[2]); i++) code.push(lines[i].slice(Math.min(indentOf(lines[i]), fence[1].length)))
      i++
      out.push(['pre', ['code', code.join('\n')]])
    } else if (heading) {
      out.push([`h${Math.min(heading[1].length + 2, 6)}`, ...inline(heading[2])])
      i++
    } else if (RULE.test(line)) {
      out.push(['hr'])
      i++
    } else if (/^\s{0,3}>/.test(line)) {
      const quoted = []
      for (; i < lines.length && /^\s{0,3}>/.test(lines[i]); i++) quoted.push(lines[i].replace(/^\s{0,3}>\s?/, ''))
      out.push(['blockquote', ...blocks(quoted, depth + 1)])
    } else if (line.includes('|') && TABLE.test(lines[i + 1] ?? '')) {
      const cells = row => row.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(c => inline(c.trim().replace(/\\\|/g, '|')))
      const head = cells(line)
      const rows = []
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) rows.push(cells(lines[i]))
      out.push(['table', ['thead', ['tr', ...head.map(c => ['th', ...c])]], ['tbody', ...rows.map(r => ['tr', ...head.map((_, k) => ['td', ...(r[k] ?? [])])])]])
    } else if (ITEM.test(line)) {
      const list = listAt(lines, i, depth)
      out.push(list.block)
      i = list.end
    } else {
      const words = []
      for (; i < lines.length && lines[i].trim() && (words.length === 0 || !startsBlock(lines[i])); i++) words.push(lines[i].trim())
      out.push(['p', ...inline(words.join('\n'))])
    }
  }
  return out
}

function startsBlock(line) {
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || ITEM.test(line) || /^\s{0,3}>/.test(line)
}

/** The list that starts at line `i`, with what's nested in its items, and the line after it. */
function listAt(lines, i, depth) {
  const [, indent, mark] = ITEM.exec(lines[i])
  const ordered = /\d/.test(mark)
  const items = []
  while (i < lines.length) {
    const item = ITEM.exec(lines[i])
    if (!item || /\d/.test(item[2]) !== ordered || item[1].length > indent.length + 1) break
    const inner = [item[3]]
    // What belongs to the item: anything further in than its mark, and a line that just goes on.
    for (i++; i < lines.length; i++) {
      const line = lines[i]
      const next = line.trim() ? line : lines.slice(i).find(l => l.trim())
      if (next === undefined || (!line.trim() && indentOf(next) <= item[1].length)) break
      if (line.trim() && indentOf(line) <= item[1].length && startsBlock(line)) break
      inner.push(line.slice(Math.min(indentOf(line), item[1].length + item[2].length + 1)))
    }
    const task = /^\[([ xX])\]\s+/.exec(inner[0])
    if (task) inner[0] = `${task[1] === ' ' ? '☐' : '☑'} ${inner[0].slice(task[0].length)}`
    const [first, ...rest] = blocks(inner, depth + 1)
    items.push(['li', ...(first?.[0] === 'p' ? first.slice(1) : first ? [first] : []), ...rest])
    // A blank line between two items doesn't end the list.
    const after = lines.findIndex((l, k) => k >= i && l.trim())
    if (after > i && ITEM.test(lines[after]) && indentOf(lines[after]) <= indent.length + 1) i = after
  }
  const first = ordered ? Number.parseInt(mark, 10) : 1
  return { block: ordered ? ['ol', ...(first === 1 ? [] : [{ start: String(first) }]), ...items] : ['ul', ...items], end: i }
}

// How long some may be is so that a mark that's never closed doesn't have the whole answer searched.
const INLINE = [
  // Code first: nothing inside it is formatted.
  [/``(.+?)``|`([^`\n]+)`/, m => ['code', (m[1] ?? m[2]).trim() || (m[1] ?? m[2])]],
  [/\[([^\]\n]{1,1000})\]\((https?:\/\/[^\s)]+)\)/, m => ['a', { href: m[2] }, ...inline(m[1])]],
  [/https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]*_]/, m => ['a', { href: m[0] }, m[0]]],
  [/\*\*(?=\S)([^\n]{0,2000}?\S)\*\*(?!\*)|(?<!\w)__(?=\S)([^\n]{0,2000}?\S)__(?!\w)/, m => ['strong', ...inline(m[1] ?? m[2])]],
  [/(?<![\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])|(?<!\w)_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/, m => ['em', ...inline(m[1] ?? m[2])]],
  [/~~(?=\S)([^\n]{0,2000}?\S)~~/, m => ['s', ...inline(m[1])]],
]

/** A line's code, links, bold, italic and struck-out words. */
function inline(text) {
  const out = []
  // Where each kind comes next. It's looked for again only once that's been passed.
  const kinds = INLINE.map(([pattern, make]) => ({ pattern: new RegExp(pattern, 'g'), make, next: { index: -1 } }))
  let at = 0
  for (;;) {
    for (const kind of kinds) {
      if (!kind.next || kind.next.index >= at) continue
      kind.pattern.lastIndex = at
      kind.next = kind.pattern.exec(text)
    }
    const [first, ...others] = kinds.filter(kind => kind.next)
    if (!first) break
    const { make, next } = others.reduce((best, kind) => (kind.next.index < best.next.index ? kind : best), first)
    if (next.index > at) out.push(text.slice(at, next.index))
    out.push(make(next))
    at = next.index + next[0].length
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}

// --- diffs ------------------------------------------------------------------------------------------

/** A file's unified diff as lines with their numbers: kind `add`, `del`, `same`, or `gap` where some are left out. */
function patchLines(patch) {
  const out = []
  let was = 0
  let is = 0
  let left = { was: 0, is: 0 }
  for (const line of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line)
    if (hunk) {
      was = Number(hunk[1])
      is = Number(hunk[3])
      left = { was: Number(hunk[2] ?? 1), is: Number(hunk[4] ?? 1) }
      if (out.length > 0 || was > 1) out.push({ kind: 'gap', text: hunk[5] })
      continue
    }
    // Outside the numbers a hunk gives are git's own lines, which can start with + or - too.
    if (left.was <= 0 && left.is <= 0) continue
    const mark = line[0]
    if (mark === '\\') continue
    if (mark !== '+') left.was--
    if (mark !== '-') left.is--
    if (mark === '+') out.push({ kind: 'add', is: is++, text: line.slice(1) })
    else if (mark === '-') out.push({ kind: 'del', was: was++, text: line.slice(1) })
    else out.push({ kind: 'same', was: was++, is: is++, text: line.slice(1) })
  }
  return out
}
