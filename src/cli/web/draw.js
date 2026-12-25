// Drawing. Each part of the page is described anew whenever something changes, and what's on the page
// is made to match. An element that's still there stays the same one, so what you're typing, where you
// are in it and what you opened are left alone.

const SVG = 'http://www.w3.org/2000/svg'
const HANDLERS = ['onclick', 'oninput', 'onchange', 'onkeydown', 'ontoggle', 'onpaste', 'ondragover', 'ondragleave', 'ondrop']

/**
 * An element: h('button.main', { onclick }, 'Send'). Inside it go elements, words, lists of those, or
 * nothing (null, false). Words are only ever words: nothing is read as HTML.
 */
function h(what, ...inside) {
  const [tag, ...classes] = what.split('.')
  const el = tag === 'svg' || tag === 'use' ? document.createElementNS(SVG, tag) : document.createElement(tag)
  if (classes.length > 0) el.setAttribute('class', classes.join(' '))
  const props = inside[0] && Object.getPrototypeOf(inside[0]) === Object.prototype ? inside.shift() : {}
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false || name === 'value' || name === 'checked') continue
    // Whatever it returns: a handler's `false` would cancel the click, the paste…
    if (name.startsWith('on')) el[name] = e => void value(e)
    else el.setAttribute(name, value === true ? '' : value)
  }
  el.append(...inside.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false && x !== ''))
  // After what's inside: a list's value is one of its options.
  el.has = Object.fromEntries(['value', 'checked'].filter(k => k in props).map(k => [k, props[k]]))
  Object.assign(el, el.has)
  return el
}

/** An element whose inside changes only when `same` does (a long answer, a diff): it isn't made again until then. */
function once(el, same, inside) {
  el.setAttribute('data-once', '')
  return Object.assign(el, { same, inside })
}

function fill(el) {
  for (const x of [el, ...(el.querySelectorAll?.('[data-once]') ?? [])]) {
    if (!x.inside) continue
    x.replaceChildren(...[x.inside()].flat(Infinity))
    x.inside = null
  }
}

/** Makes what's in `root` be `fresh`. */
function draw(root, ...fresh) {
  const at = document.activeElement
  const inIt = at !== root && root.contains(at)
  const caret = inIt && typeof at.selectionStart === 'number' ? [at.selectionStart, at.selectionEnd] : null
  children(root, fresh.flat(Infinity).filter(Boolean))
  // Moving an element takes the focus from it.
  if (!inIt || document.activeElement === at) return
  if (!at.isConnected) return root.closest('[tabindex]')?.focus({ preventScroll: true })
  at.focus({ preventScroll: true })
  if (caret) at.setSelectionRange(...caret)
}

function children(old, fresh) {
  const wanted = new Set(fresh.map(x => x.dataset?.key))
  for (const c of [...old.children]) if (c.dataset?.key && !wanted.has(c.dataset.key)) c.remove()
  const kept = new Map([...old.children].filter(c => c.dataset?.key).map(c => [c.dataset.key, c]))
  let at = old.firstChild
  for (const next of fresh.map(x => (typeof x === 'string' ? document.createTextNode(x) : x))) {
    const key = next.dataset?.key
    const same = key ? kept.get(key) : at?.dataset?.key ? null : at
    if (same?.nodeName !== next.nodeName) {
      fill(next)
      old.insertBefore(next, at)
      continue
    }
    if (same === at) at = at.nextSibling
    else old.insertBefore(same, at)
    if (same.nodeType === 3) {
      if (same.data !== next.data) same.data = next.data
    } else match(same, next)
  }
  while (at) {
    const gone = at
    at = at.nextSibling
    gone.remove()
  }
}

function match(old, fresh) {
  // Whether it's open is up to whoever looks at it.
  const yours = name => name === 'open' && (old.nodeName === 'DETAILS' || old.nodeName === 'DIALOG')
  for (const { name } of [...old.attributes]) if (!fresh.hasAttribute(name) && !yours(name)) old.removeAttribute(name)
  for (const { name, value } of fresh.attributes) if (old.getAttribute(name) !== value && !yours(name)) old.setAttribute(name, value)
  for (const on of HANDLERS) old[on] = fresh[on]
  if (fresh.inside) {
    if (old.same !== fresh.same) {
      old.replaceChildren(...[fresh.inside()].flat(Infinity))
      old.same = fresh.same
    }
  } else children(old, [...fresh.childNodes])
  for (const [k, v] of Object.entries(fresh.has ?? {})) if (old[k] !== v) old[k] = v
}

function icon(name, kind = name) {
  return h('svg', { class: `icon ${kind}`, 'aria-hidden': 'true' }, h('use', { href: `#${name}` }))
}

/** What markdown() makes, as elements. Links open beside the page, and aren't told where they were. */
function element(x) {
  if (typeof x === 'string') return x
  const [tag, ...inside] = x
  const props = inside[0] && !Array.isArray(inside[0]) && typeof inside[0] === 'object' ? inside.shift() : {}
  return h(tag, tag === 'a' ? { ...props, target: '_blank', rel: 'noreferrer' } : props, ...inside.map(element))
}

/** Claude's Markdown. */
const prose = text => once(h('div.prose'), text, () => markdown(text).map(element))
/** A line of it. */
const words = text => inline(text).map(element)
