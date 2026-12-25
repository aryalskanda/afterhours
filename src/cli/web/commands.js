// The Commands part: copying a command, and the checks. It's the whole page while Afterhours isn't
// running, and copying goes on working when nothing answers any more.

const commands = (() => {
  const get = id => document.getElementById(id)
  const { os, version } = document.body.dataset
  const title = get('title'), again = get('again'), found = get('found')

  // The key in the address has done its work.
  history.replaceState(null, '', '/web' + location.hash)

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
    if (e.key === 'Enter' && e.target.matches('.command input')) copy(e.target.closest('.command').querySelector('.copy'))
  })
  document.addEventListener('input', e => e.target.removeAttribute('aria-invalid'))

  let busy = false, last = 0, shown = ''

  function say(level, text) {
    get('level').setAttribute('class', 'icon ' + level)
    get('level').firstChild.setAttribute('href', '#' + (level || 'info'))
    title.textContent = text
    dispatchEvent(new CustomEvent('checked', { detail: { level, title: text } }))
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
  // Back from the terminal, where you may just have fixed something. With another part of the page
  // open, only when there was something to fix: the checks start Claude Code and ask the relay.
  addEventListener('focus', () => {
    if (Date.now() - last > 3000 && (!get('commands')?.hidden || get('level').matches('.bad'))) check()
  })
  check()
  return { check, put }
})()
