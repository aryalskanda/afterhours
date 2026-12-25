// The rows the page is made of: a choice with its value, a switch, a field, and the sheet that opens
// over the page.

/** What you've typed so far, by field: it's kept here, so the page can be drawn again around it. */
const typed = {}

/** The whole row opens its list, not only the words on its right. */
function openList(e) {
  const list = e.currentTarget.querySelector('select')
  if (list.contains(e.target) || list.disabled || !list.showPicker) return
  e.preventDefault()
  list.focus()
  list.showPicker()
}

/** A list to choose from: `options` are [value, words] pairs. */
function list(name, value, options, choose, o = {}) {
  return h('select', { 'aria-label': name, value: String(value), disabled: o.disabled, onchange: e => choose(e.target.value) }, options.map(([v, text]) => h('option', { value: String(v) }, text)))
}

/** A row with one choice. */
function pick(name, value, options, choose, o = {}) {
  return [h('label.pick', { 'data-key': `p-${name}`, onclick: openList }, h('span', name), list(name, value, options, choose, o)), o.hint && h('p.soft', { 'data-key': `h-${name}` }, o.hint)]
}

/** A row that's on or off. */
function toggle(name, on, set, o = {}) {
  const key = `s-${name}`
  const change = async e => {
    // Shown as you left it until it's answered; then as it is.
    const box = e.target
    box.disabled = true
    await set(box.checked)
    show()
    if (document.activeElement === document.body) box.focus({ preventScroll: true })
  }
  return [h('label.pick', { 'data-key': key }, h('span', name), h('input', { type: 'checkbox', role: 'switch', checked: on, disabled: o.disabled, onchange: change })), o.hint && h('p.soft', { 'data-key': `h-${name}` }, o.hint)]
}

/** A row that leads somewhere. */
function leads(name, value, go, o = {}) {
  return h('button.whole', { type: 'button', 'data-key': `l-${o.key ?? name}`, onclick: go }, h('span', name), value && h('span.value.soft', value), h('span.chevron', { 'aria-hidden': 'true' }, '›'))
}

/**
 * Something to type. `o.send`: what Enter does (in a field of several lines, with Ctrl or ⌘).
 * `o.first`: a sheet opens with the cursor in it.
 */
function field(key, name, o = {}) {
  const send = e => {
    if (e.key !== 'Enter' || e.isComposing || (o.lines && !e.metaKey && !e.ctrlKey)) return
    e.preventDefault()
    o.send?.()
  }
  return h(o.lines ? 'textarea.field' : 'input.field', {
    'data-key': `f-${key}`, 'aria-label': name, placeholder: o.placeholder ?? name, rows: o.lines, type: o.lines ? null : (o.type ?? 'text'),
    autocomplete: 'off', autocapitalize: o.plain ? 'off' : null, spellcheck: o.plain ? 'false' : null, autofocus: o.first, value: typed[key] ?? '',
    oninput: e => {
      typed[key] = e.target.value
      o.input?.(e.target.value)
    },
    onkeydown: send,
  })
}

function part(key, title, more, ...inside) {
  return h('section', { 'data-key': key }, h('div.head', h('h2', title), more), inside)
}

// --- the sheet --------------------------------------------------------------------------------------

/** What's open over the page: { title, inside, left }. `inside` draws it; `left` is told when it closes. */
let sheet = null

function openSheet(o) {
  sheet = o
  render()
}

/** `done`: it did what it was for, so it isn't left. */
function closeSheet(done = false) {
  const was = sheet
  sheet = null
  if (!done) was?.left?.()
  render()
}

function drawSheet() {
  const dialog = document.getElementById('sheet')
  if (!sheet) {
    if (dialog.open) dialog.close()
    draw(dialog)
    return
  }
  dialog.onclose = () => void (sheet && closeSheet())
  // Beside the sheet is out of it.
  dialog.onmousedown = e => void (e.target === dialog && closeSheet())
  draw(dialog, h('div.top', { 'data-key': 'top' }, h('h2', sheet.title), h('button', { type: 'button', onclick: () => closeSheet() }, sheet.close ?? 'Close')), h('div.inside', { 'data-key': 'in' }, sheet.inside()))
  if (!dialog.open) dialog.showModal()
}
