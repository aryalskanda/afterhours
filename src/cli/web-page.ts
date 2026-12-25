// The page `cq web` opens: HTML, style and script in one response, and everything put into it escaped.
// The commands are there at once; the checks follow from /web/checks, as they can take a few seconds.
// Served by the daemon, it has the tasks and the settings as well: the scripts in web/ draw those from
// what /web/live says, and have things done through /web/ask. Without one, it's the commands alone.

import { describeAnswers } from '@afterhours/protocol'
import { duration } from '../daemon/format'
import { heldLabel, RESET_URL } from '../daemon/limits'
import { labelFromId } from '../daemon/models'
import { BRAND } from '../shared/brand'
import { CHAIN, SCOUT } from '../shared/types'
import { CHAIN_KEEPS, effortLabel, EFFORTS, HOW, PERMISSIONS } from '../telegram/ui'
import { nextClock } from '../telegram/when'
import type { Check, Line } from './doctor'
import { BOTFATHER } from './telegram'
import { shellQuote } from './util'
import { groups, type Card, type Env } from './web-commands'
import app from './web/app.js' with { type: 'text' }
import commands from './web/commands.js' with { type: 'text' }
import compose from './web/compose.js' with { type: 'text' }
import draw from './web/draw.js' with { type: 'text' }
import live from './web/live.js' with { type: 'text' }
import logic from './web/logic.js' with { type: 'text' }
import style from './web/page.css' with { type: 'text' }
import rows from './web/rows.js' with { type: 'text' }
import settings from './web/settings.js' with { type: 'text' }
import task from './web/task.js' with { type: 'text' }
import tasks from './web/tasks.js' with { type: 'text' }

export interface PageInfo {
  env: Env
  /** "macOS 26.1" */
  system: string
  version: string
  /** `cq web` serves it itself, from the terminal it was typed in. */
  standalone: boolean
  /** Seen from another computer, through a tunnel: the commands aren't for the one you're at. */
  tunnel?: boolean
  /**
   * The daemon serves it, so it can do things. `key`: what it shows to have them done, right after
   * `cq web` opened it; the browser keeps it under the name `store`.
   */
  control?: { store: string; key?: string }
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
  const { env, control } = info
  const name = esc(env.name)
  const again: Line = { run: `${env.cq} web` }
  const data = [
    `data-os="${env.os}"`,
    `data-version="${esc(info.version)}"`,
    info.tunnel ? 'data-tunnel' : '',
    control ? `data-store="${control.store}"` : '',
    control?.key ? `data-key="${control.key}"` : '',
  ]
  // The part with the tasks is empty until the script has heard how things stand.
  const main = control
    ? `<div class="app">
<nav aria-label="${BRAND.name}"><a class="home" href="#tasks">${MARK}<span>${BRAND.name}<small>${name}</small></span></a>
<a class="tab" href="#tasks">Tasks<span class="count" id="count" hidden></span></a><a class="tab" href="#finished">Finished</a><a class="tab" href="#settings">Settings</a><a class="tab" href="#commands">Commands</a></nav>
<main><div id="banner"></div><div id="view" tabindex="-1"></div><div id="commands" hidden>${commandsPart(info)}</div></main>
</div>
<dialog id="sheet"></dialog>
<div id="toast" role="status" popover="manual"></div>`
    : `<main>${commandsPart(info)}</main>`
  return html(
    nonce,
    `${BRAND.name} on ${env.name}`,
    `<body ${data.filter(Boolean).join(' ')}>
${main}
<p id="said" class="unseen" role="status"></p>
<template id="lost"><ul class="group">${card({ title: 'This page has lost touch with Afterhours', say: 'If you stopped it, that’s why. The commands below still copy. To see the checks again:', lines: [again] })}</ul></template>
<template id="expired"><ul class="group">${card({ title: 'This page has been open for a while', say: 'It works for a week at a time. To open it again:', lines: [again] })}</ul></template>
${ICONS}
<script nonce="${nonce}">${script(control !== undefined)}</script>
</body>`,
  )
}

/** The checks, and every handy command to copy. */
function commandsPart(info: PageInfo): string {
  const { env } = info
  const name = esc(env.name)
  const terminal = env.os === 'mac' ? 'Terminal' : env.os === 'windows' ? 'PowerShell' : 'a terminal'
  const where = info.tunnel ? `${terminal} on <b>${name}</b>, not on the computer you’re at,` : terminal
  const paste = `paste it in ${where} and press ${env.os === 'mac' ? 'Return' : 'Enter'}`
  const notFound = env.cq === 'cq' ? ' If it can’t find <code>cq</code>, open a new terminal window.' : ''
  const title = info.control ? '<h1 tabindex="-1">Commands</h1>' : `${MARK}<h1>${BRAND.name} on ${name}</h1>`
  const only = info.control ? 'Only you can open this page. Another browser of yours needs its own <code>cq web</code>.' : 'Nobody else can open this page, and it can’t run anything itself.'
  return `<header>${title}
<p>Copy a command, ${paste}.${notFound}${info.standalone ? ' Leave the terminal where you typed <code>cq web</code> open and use another one: this page comes from there.' : ''}</p></header>
<section>
<div class="head"><svg class="icon" id="level" aria-hidden="true"><use href="#info"/></svg><h2 id="title" role="status">Checking…</h2><span id="when"></span><button id="again" type="button" disabled>Check again</button></div>
<div id="found"></div>
<details class="group" id="every" hidden><summary>Everything it checked</summary><ul id="all"></ul>${row('<p>The same in a terminal:</p>', { run: `${env.cq} doctor` })}</details>
</section>
${groups(env)
  .map(g => `<section><div class="head"><h2>${esc(g.title)}</h2></div><ul class="group">${g.cards.map(c => card(c)).join('')}</ul></section>`)
  .join('\n')}
<footer>${esc(info.system)} · ${BRAND.name} ${esc(info.version)} · <a href="https://github.com/${BRAND.repo}#readme" target="_blank" rel="noreferrer">How it all works</a><br>${only}</footer>`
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
<style nonce="${nonce}">${style}</style>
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

/**
 * What the page has in common with the bot and the terminal: the same words, and the very same
 * functions, so they can't come to differ. A function here uses nothing from outside itself.
 */
export function shared(): string {
  const words = { HOW, PERMISSIONS, EFFORTS, CHAINS: [CHAIN, SCOUT], CHAIN_KEEPS, RESET_URL }
  const functions = { shellQuote, describeAnswers, duration, nextClock, labelFromId, effortLabel, heldLabel }
  return [
    // In a script, only "<" could end it early.
    ...Object.entries(words).map(([name, value]) => `const ${name} = ${JSON.stringify(value).replace(/</g, '\\u003c')}`),
    ...Object.entries(functions).map(([name, fn]) => `const ${name} = ${fn.toString()}`),
  ].join('\n')
}

/** What runs in the browser: the commands always, and first, so that they copy whatever else goes wrong. */
function script(control: boolean): string {
  const parts = [shared(), commands, ...(control ? [logic, draw, live, rows, compose, tasks, task, settings, app] : [])]
  return `(() => {\n'use strict'\n${parts.join('\n')}\n})()`
}
