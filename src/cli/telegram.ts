import { BRAND } from '../shared/brand'
import { loadConfig, saveConfig } from '../shared/config'
import type { TelegramStatus } from '../telegram/bot'
import { openLink } from './clipboard'
import { agentLoaded, daemonHealth, daemonTelegram, qr, restartAgent } from './util'

export const TOKEN_RE = /^\d+:[\w-]{20,}$/

/** BotFather, Telegram's own bot for making bots, with the command for a new one typed already. */
export const BOTFATHER = 'https://t.me/BotFather?text=/newbot'

/** Opens your bot with a Start button that sends it the code: one tap and it's paired (tryPair in the bot). */
export function pairLink(bot: string, code: string): string {
  return `https://t.me/${bot.replace(/^@/, '')}?start=${code}`
}

/** The link that pairs, for a phone's camera and to click, and what to type where neither works. */
function pairing(bot: string, code: string): string {
  const link = pairLink(bot, code)
  return `${qr(link)}\n\n  ${link}\n\n(Or find ${bot} in Telegram yourself, and send it: /start ${code})`
}

/** Asks Telegram who the token belongs to. */
export async function botName(token: string): Promise<string> {
  const res = await fetch(`https://api.telegram.org/bot${token}/getMe`, { signal: AbortSignal.timeout(15_000) })
  const body = (await res.json()) as { ok: boolean; result?: { username?: string }; description?: string }
  if (!body.ok || !body.result) throw new Error(body.description ?? `HTTP ${res.status}`)
  return `@${body.result.username}`
}

/** The bot's name, when Telegram accepts the token; null when it doesn't (it says why). */
export async function checkToken(token: string): Promise<string | null> {
  try {
    return await botName(token)
  } catch (err) {
    console.error(`Telegram didn't accept that token: ${err instanceof Error ? err.message : err}`)
    return null
  }
}

/** `cq telegram [token|off]`: connects the bot, restarts, and waits for you to pair. */
export async function telegramCommand(args: string[]): Promise<boolean> {
  const config = loadConfig()
  const arg = args[0]
  if (arg === 'off') {
    config.telegram.enabled = false
    saveConfig(config)
    console.log('Telegram is off. Your bot token is kept; run cq telegram <token> to turn it back on.')
    return true
  }
  if (!arg) {
    const s = await daemonTelegram()
    if (!config.telegram.enabled || !config.telegram.token) console.log(`Telegram is not set up. Make a bot with @BotFather (${BOTFATHER}), then run: cq telegram <token>`)
    else if (!s?.bot) console.log(`Your bot isn't connected right now${s ? '' : `: ${BRAND.name} isn't running`}. cq doctor says what to do.`)
    else if (s.paired || !s.pairCode) console.log(`${s.bot} is paired with ${s.owner}.`)
    else console.log(`${s.bot} is waiting to pair. Scan this with your phone, or open the link, and tap Start:\n\n${pairing(s.bot, s.pairCode)}`)
    return true
  }
  if (!TOKEN_RE.test(arg)) {
    console.error("That doesn't look like a bot token. @BotFather gives one like 123456789:AAH4…")
    return false
  }
  const bot = await checkToken(arg)
  return bot !== null && connectBot(arg, bot)
}

/** Has the engine use this bot, then pairs your phone with it; false when it isn't paired in the end (it says why). */
export async function connectBot(token: string, bot: string): Promise<boolean> {
  const config = loadConfig()
  const sameBot = config.telegram.token?.split(':')[0] === token.split(':')[0]
  config.telegram = {
    enabled: true,
    token,
    // A new token for the same bot (after /revoke) keeps you paired.
    ownerId: sameBot ? config.telegram.ownerId : null,
    ownerName: sameBot ? config.telegram.ownerName : null,
  }
  saveConfig(config)
  console.log(`Connected to ${bot}.`)

  if (agentLoaded()) restartAgent()
  else if (!(await daemonHealth())) {
    // No service manager here, and no `cq daemon` that would pick this up.
    console.error(`${BRAND.name} isn't running yet. Start it (cq daemon), then run cq telegram: it shows the link to tap.`)
    return false
  }

  // This bot, not the one from before: a running `cq daemon` takes a few seconds to change over.
  let status = await daemonTelegram()
  for (let i = 0; i < 30 && status?.bot !== bot; i++) {
    await Bun.sleep(1000)
    status = await daemonTelegram()
  }
  if (status?.bot !== bot) {
    console.error(`${BRAND.name} didn't pick up the bot. Check cq doctor and cq logs, then run cq telegram: it shows the link to tap.`)
    return false
  }
  if (status.paired || !status.pairCode) {
    console.log(`✅ Paired with ${status.owner}. Send the bot a prompt to try it.`)
    return true
  }
  return pairPhone(status.bot, status.pairCode)
}

/** Opens your bot here and shows the same link for your phone, then waits for the tap on Start. */
export async function pairPhone(
  bot: string,
  code: string,
  o: { open?: (url: string) => Promise<boolean>; status?: () => Promise<TelegramStatus | null>; pause?: (ms: number) => Promise<void> } = {},
): Promise<boolean> {
  const { open = openLink, status = daemonTelegram, pause = Bun.sleep } = o
  const opened = await open(pairLink(bot, code))
  console.log(`\nLast thing: ${opened ? `tap Start in ${bot}, which is opening in Telegram. On your phone instead, scan this:` : 'scan this with your phone, or open the link, and tap Start:'}\n`)
  console.log(`${pairing(bot, code)}\n\nWaiting for you to tap Start (Ctrl-C to stop waiting)…`)
  for (let i = 0; i < 300; i++) {
    await pause(2000)
    const s = await status()
    if (s?.paired) {
      console.log(`✅ Paired with ${s.owner}. Send the bot what Claude should do.`)
      return true
    }
  }
  console.log('Still not paired. Run cq telegram (no arguments) to see the link again.')
  return false
}
