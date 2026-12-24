// The page `cq web` opens: HTML, style and script in one response, and everything put into it escaped.
// The commands are there at once; the checks follow from /web/checks, as they can take a few seconds.
// Copying goes on working when nothing answers any more (you just stopped Afterhours, say).

import { BRAND } from '../shared/brand'
import type { Check, Line } from './doctor'
import { BOTFATHER } from './telegram'
import { shellQuote } from './util'
import { groups, type Card, type Env } from './web-commands'

export interface PageInfo {
  env: Env
  /** "macOS 26.1" */
  system: string
  version: string
  /** `cq web` serves it itself, from the terminal it was typed in. */
  standalone: boolean
  /** Seen from another computer, through a tunnel: the commands aren't for the one you're at. */
  tunnel?: boolean
}

/** What /web/checks answers. */
export interface Found {
  version: string
  level: 'ok' | 'bad'
  title: string
  /** What to do something about, and every check. */
  html: string
  all: string
}

export function page(info: PageInfo, nonce: string): string {
  const { env } = info
  const name = esc(env.name)
  const terminal = env.os === 'mac' ? 'Terminal' : env.os === 'windows' ? 'PowerShell' : 'a terminal'
  const where = info.tunnel ? `${terminal} on <b>${name}</b>, not on the computer you’re at,` : terminal
  const paste = `paste it in ${where} and press ${env.os === 'mac' ? 'Return' : 'Enter'}`
  const notFound = env.cq === 'cq' ? ' If it can’t find <code>cq</code>, open a new terminal window.' : ''
  const again: Line = { run: `${env.cq} web` }
  return html(
    nonce,
    `${BRAND.name} on ${env.name}`,
    `<body data-os="${env.os}" data-version="${esc(info.version)}">
<main>
<header>${MARK}<h1>${BRAND.name} on ${name}</h1>
<p>Copy a command, ${paste}.${notFound}${info.standalone ? ' Leave the terminal where you typed <code>cq web</code> open and use another one: this page comes from there.' : ''}</p></header>
<section>
<div class="head"><svg class="icon" id="level" aria-hidden="true"><use href="#info"/></svg><h2 id="title" role="status">Checking…</h2><span id="when"></span><button id="again" type="button" disabled>Check again</button></div>
<div id="found"></div>
<details class="group" id="every" hidden><summary>Everything it checked</summary><ul id="all"></ul>${row('<p>The same in a terminal:</p>', { run: `${env.cq} doctor` })}</details>
</section>
${groups(env)
  .map(g => `<section><div class="head"><h2>${esc(g.title)}</h2></div><ul class="group">${g.cards.map(c => card(c)).join('')}</ul></section>`)
  .join('\n')}
<footer>${esc(info.system)} · ${BRAND.name} ${esc(info.version)} · <a href="https://github.com/${BRAND.repo}#readme" target="_blank" rel="noreferrer">How it all works</a><br>Nobody else can open this page, and it can’t run anything itself.</footer>
</main>
<p id="said" class="unseen" role="status"></p>
<template id="lost"><ul class="group">${card({ title: 'This page has lost touch with Afterhours', say: 'If you stopped it, that’s why. The commands below still copy. To see the checks again:', lines: [again] })}</ul></template>
<template id="expired"><ul class="group">${card({ title: 'This page has been open for a while', say: 'It works for a week at a time. To open it again:', lines: [again] })}</ul></template>
${ICONS}
<script nonce="${nonce}">${script()}</script>
</body>`,
  )
}

/** For a browser without the cookie. It could be anyone's on this computer, so it tells nothing about it. */
export function closedPage(nonce: string, usedLink: boolean): string {
  return html(
    nonce,
    BRAND.name,
    `<body><main class="closed">${MARK}<h1>${usedLink ? 'This link has been used, or is too old' : 'This page opens from a terminal'}</h1>
<p>Type this in a terminal on the computer ${BRAND.name} is on:</p><p><code>cq web</code></p></main></body>`,
  )
}

/** The checks as the page shows them: what to do something about first, with how. */
export function found(list: Check[], version: string): Found {
  const problems = list.filter(c => c.level === 'bad' && !c.follows)
  const ideas = list.filter(c => c.level !== 'bad' && c.fix)
  const rows = (some: Check[]) => some.map(c => card({ title: said(c), lines: c.fix ?? [] }, c.level)).join('')
  return {
    version,
    level: problems.length > 0 ? 'bad' : 'ok',
    title: problems.length === 0 ? 'Everything’s fine' : problems.length === 1 ? 'One thing to fix' : `${problems.length} things to fix`,
    html:
      (problems.length > 0 ? `<ul class="group problems">${rows(problems)}</ul>` : '') +
      (ideas.length > 0 ? `<h3 class="ideas">Worth doing</h3><ul class="group">${rows(ideas)}</ul>` : ''),
    all: list.map(c => `<li>${icon(c.level)}<span>${esc(said(c))}</span></li>`).join(''),
  }
}

/** The check's words, and what to do in words only where there's no command for it. */
function said(c: Check): string {
  return c.fix ? c.text : c.text + (c.hint ?? '')
}

const LEVELS: Record<Check['level'], string> = { ok: 'Fine', bad: 'Problem', warn: 'Worth doing', info: 'Note' }

function icon(level: Check['level']): string {
  return `<svg class="icon ${level}" role="img" aria-label="${LEVELS[level]}"><use href="#${level === 'warn' ? 'bad' : level}"/></svg>`
}

function card(c: Card, level?: Check['level']): string {
  const about = `<h3>${level ? icon(level) : ''}<span>${esc(c.title)}</span></h3>${c.warn ? `<p class="warn">${esc(c.warn)}</p>` : ''}${c.say ? `<p>${linked(c.say)}</p>` : ''}`
  // The title is about the first command, unless that has words of its own.
  const [first, ...more] = c.lines
  const rows = first && !first.say ? row(about, first) + more.map(sayRow).join('') : row(about) + c.lines.map(sayRow).join('')
  return `<li class="card">${rows}</li>`
}

function sayRow(l: Line): string {
  return row(l.say ? `<p>${linked(l.say)}</p>` : '', l)
}

/** Words with their command: beside them when it's short, under them when it isn't. */
function row(words: string, l?: Line): string {
  const beside = l && !l.blank && l.run.length <= 24
  return `<div class="row${beside ? ' beside' : ''}">${words ? `<div>${words}</div>` : ''}${l ? command(l) : ''}</div>`
}

const BLANKS: Record<NonNullable<Line['blank']>, string> = {
  token: 'the bot’s token',
  folder: 'a folder, like ~/Projects',
  network: 'the network’s name',
}

function command(l: Line): string {
  const blank = l.blank ? `<input name="${l.blank}" placeholder="${BLANKS[l.blank]}" aria-label="${BLANKS[l.blank]}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">` : ''
  return `<div class="command"><code>${esc(l.run)}</code>${blank}<button class="copy" type="button" aria-label="Copy ${esc(l.run)}">Copy</button></div>`
}

/** Telegram's own bot for making bots is a tap away, with /newbot typed where that's what to send it. */
function linked(text: string): string {
  return esc(text).replace('@BotFather', `<a href="${text.includes('/newbot') ? BOTFATHER : 'https://t.me/BotFather'}" target="_blank" rel="noreferrer">@BotFather</a>`)
}

export function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/** The document around a page's body. */
function html(nonce: string, title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(MARK)}">
<style nonce="${nonce}">${STYLE}</style>
</head>
${body}
</html>
`
}

const MARK =
  '<svg xmlns="http://www.w3.org/2000/svg" class="mark" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#0e1320"/><path d="M19.5 6.5a10 10 0 1 0 6 17.8A11 11 0 0 1 19.5 6.5Z" fill="#f5a524"/></svg>'

const ICONS = `<svg class="unseen" aria-hidden="true">
<symbol id="ok" viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="bad" viewBox="0 0 16 16"><path d="M8 3v6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><circle cx="8" cy="12.7" r="1.5" fill="currentColor"/></symbol>
<symbol id="info" viewBox="0 0 16 16"><circle cx="8" cy="8" r="2" fill="currentColor"/></symbol>
</svg>`

// Quiet and native: grouped lists on a plain page. Amber is only for what needs you, red only for
// what can't be undone.
const STYLE = `
:root{color-scheme:light dark;--page:#f2f2f7;--group:#fff;--hair:rgba(60,60,67,.18);--text:#16181d;--soft:#5f5f68;--box:#f2f2f7;--button:#fff;--accent:#b45309;--on-accent:#fff;--good:#15803d;--danger:#b91c1c}
@media (prefers-color-scheme:dark){:root{--page:#0e1320;--group:#161e31;--hair:rgba(255,255,255,.1);--text:#e9ecf3;--soft:#9ba6bc;--box:#0e1320;--button:#232d45;--accent:#f5a524;--on-accent:#1a1204;--good:#4ade80;--danger:#f87171}}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--text);font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-text-size-adjust:100%}
main{max-width:44rem;margin:0 auto;padding:2.25rem 1rem 3rem}
h1,h2,h3,p,ul{margin:0;padding:0}
ul{list-style:none}
a{color:inherit;text-underline-offset:2px}
.mark{width:2.25rem;height:2.25rem;display:block;margin-bottom:.75rem}
h1{font-size:1.5rem;line-height:1.25;font-weight:650;letter-spacing:-.01em;overflow-wrap:anywhere}
header p{margin-top:.35rem;color:var(--soft)}
section{margin-top:2rem}
.head{display:flex;align-items:center;gap:.75rem;padding:0 1rem;margin-bottom:.5rem}
h2{font-size:1.0625rem;font-weight:600;flex:1}
#level{margin:0 -.3rem 0 0}
#when,footer{color:var(--soft);font-size:.8125rem}
.group{background:var(--group);border-radius:12px;overflow:hidden}
.group+.group,.group+.ideas,#found:not(:empty)+.group{margin-top:.75rem}
.ideas{font-size:.8125rem;font-weight:400;color:var(--soft);padding:.25rem 1rem .4rem}
.card{position:relative;padding:.8rem 1rem}
.card+.card::before{content:"";position:absolute;top:0;left:1rem;right:0;border-top:1px solid var(--hair)}
.card h3{font-size:.9375rem;font-weight:550;display:flex;gap:.45rem;overflow-wrap:anywhere}
.card h3 span{min-width:0}
.row{display:grid;gap:.35rem 1rem}
.row+.row{margin-top:.55rem}
.beside{grid-template-columns:minmax(0,1fr) minmax(0,19rem);align-items:center}
.row p{color:var(--soft);font-size:.8125rem;overflow-wrap:anywhere}
.row .warn{color:var(--danger)}
.command{grid-column:-2/-1;display:flex;flex-wrap:wrap;align-items:flex-start;gap:.25rem .5rem;background:var(--box);border-radius:8px;padding:.25rem .25rem .25rem .7rem}
code,input{font:.8125rem/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.command code{flex:1 1 0;min-width:40%;padding:.25rem 0;white-space:pre-wrap;overflow-wrap:anywhere;-webkit-user-select:all;user-select:all}
.command code:has(+input){flex:0 1 auto;min-width:0}
input{flex:1 1 9rem;min-width:0;color:var(--text);background:var(--group);border:1px solid var(--hair);border-radius:6px;padding:.2rem .5rem}
input::placeholder{color:var(--soft);opacity:1}
input[aria-invalid=true]{border-color:var(--accent)}
button{font:500 .8125rem/1.5 inherit;font-family:inherit;color:var(--text);background:var(--button);border:0;border-radius:6px;padding:.25rem .7rem;cursor:pointer}
button:disabled{color:var(--soft);cursor:default}
.copy{min-width:4.25rem}
.problems .copy{background:var(--accent);color:var(--on-accent)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.icon{flex:none;width:1rem;height:1rem;margin-top:.17rem;color:var(--soft)}
.icon.ok{color:var(--good)}
.icon.bad,.icon.warn{color:var(--accent)}
summary{padding:.7rem 1rem;cursor:pointer;color:var(--soft);font-size:.875rem}
#all{padding:0 1rem;font-size:.8125rem}
#all li{display:flex;gap:.45rem;padding:.2rem 0}
#all .icon{margin-top:.1rem}
#all span{min-width:0;overflow-wrap:anywhere}
details .row{padding:.5rem 1rem 1rem}
footer{margin:2.5rem 1rem 0;line-height:1.6}
.closed{padding-top:20vh;text-align:center}
.closed .mark{margin:0 auto 1rem}
.closed p{margin-top:.6rem;color:var(--soft)}
.closed code{display:inline-block;color:var(--text);background:var(--group);border-radius:8px;padding:.5rem 1rem;user-select:all}
.unseen{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
@media (max-width:36rem){.beside{grid-template-columns:minmax(0,1fr)}.command code:has(+input){flex:1 1 0}input{order:1;flex-basis:100%;margin-right:.45rem}.head{padding:0 .25rem}#when{display:none}}
`

/** What runs in the browser. It has the very function that quotes values here, so the tests cover it. */
function script(): string {
  return `
const shellQuote = ${shellQuote.toString()}
const get = id => document.getElementById(id)
const { os, version } = document.body.dataset
const title = get('title'), again = get('again'), found = get('found')

// The key in the address has done its work.
history.replaceState(null, '', '/web')

async function put(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement('textarea')
    area.className = 'unseen'
    area.value = text
    document.body.append(area)
    area.select()
    const done = document.execCommand('copy')
    area.remove()
    return done
  }
}

async function copy(button) {
  const command = button.closest('.command')
  const code = command.querySelector('code'), field = command.querySelector('input')
  let text = code.textContent
  if (field) {
    let value = field.value.trim()
    // Windows' "Copy as path" puts it in quotes.
    if (field.name === 'folder') value = value.replace(/^(["'])(.*)["']$/, '$2')
    if (!value) {
      field.setAttribute('aria-invalid', 'true')
      field.focus()
      return
    }
    text += ' ' + shellQuote(value, os === 'windows')
  }
  const done = await put(text)
  if (!done) getSelection().selectAllChildren(code)
  if (!field) button.focus()
  button.textContent = done ? 'Copied' : os === 'mac' ? 'Press ⌘C' : 'Press Ctrl-C'
  get('said').textContent = button.textContent
  clearTimeout(button.timer)
  button.timer = setTimeout(() => {
    button.textContent = 'Copy'
    get('said').textContent = ''
  }, 2000)
}

document.addEventListener('click', e => {
  const button = e.target.closest('.copy')
  if (button) copy(button)
})
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.matches('input')) copy(e.target.closest('.command').querySelector('.copy'))
})
document.addEventListener('input', e => e.target.removeAttribute('aria-invalid'))

let busy = false, last = 0, shown = ''

function say(level, text) {
  get('level').setAttribute('class', 'icon ' + level)
  get('level').firstChild.setAttribute('href', '#' + (level || 'info'))
  title.textContent = text
}

/** Replaces what to do, keeping what you were typing there. */
function fill(html) {
  if (html === shown) return
  const run = i => i.closest('.command').querySelector('code').textContent
  const typed = [...found.querySelectorAll('input')].map(i => ({ run: run(i), value: i.value, here: i === document.activeElement }))
  found.innerHTML = shown = html
  for (const i of found.querySelectorAll('input')) {
    const was = typed.find(t => t.run === run(i))
    if (!was) continue
    i.value = was.value
    if (was.here) i.focus()
  }
}

async function check() {
  if (busy) return
  busy = true
  again.disabled = true
  const until = Date.now() + 15000
  for (;;) {
    try {
      const res = await fetch('/web/checks')
      if (res.status === 401) {
        say('', 'Not checked')
        fill(get('expired').innerHTML)
        break
      }
      if (!res.ok) throw new Error(res.status)
      const now = await res.json()
      // Updated meanwhile, so its commands may have changed as well.
      if (now.version !== version) return location.reload()
      say(now.level, now.title)
      fill(now.html)
      get('all').innerHTML = now.all
      get('every').hidden = false
      get('when').textContent = 'Checked at ' + new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      break
    } catch {
      // It may only be restarting.
      if (Date.now() > until) {
        say('', 'Not checked')
        fill(get('lost').innerHTML)
        get('every').hidden = true
        get('when').textContent = ''
        break
      }
      say('', 'Waiting for an answer…')
      await new Promise(done => setTimeout(done, 1000))
    }
  }
  last = Date.now()
  busy = false
  again.disabled = false
}

again.addEventListener('click', check)
// Back from the terminal, where you may just have fixed something.
addEventListener('focus', () => {
  if (Date.now() - last > 3000) check()
})
check()
`
}
