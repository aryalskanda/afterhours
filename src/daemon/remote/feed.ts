// What apps hear: every notice, stored with a sequence number so an app that was offline catches
// up; queue changes as they happen; and approvals answered anywhere else.

import type { HostSession, MachineMessage, Notice as WireNotice, SignInInfo, Snapshot, State } from '@afterhours/protocol'
import type { Chains } from '../chains'
import type { Notice } from '../notify'
import type { Runner } from '../runner'
import type { Store } from '../store'
import type { RemoteDb } from './db'
import { chainInfo, jobInfo, limitsInfo, wireNotice, type ChatNames } from './wire'
import { modelsForApps } from '../models'
import type { Config } from '../../shared/config'

/** At most this many missed events are replayed (the newest); the snapshot that follows covers the rest. */
const REPLAY_LIMIT = 200

export interface FeedDeps {
  db: RemoteDb
  store: Store
  runner: Runner
  chats: ChatNames
  /** Sends to everyone listening: the apps connected now, and the pages open on this computer. */
  broadcast: (message: MachineMessage) => void
  /** Who answered an approval from an app, by approval code. */
  resolvedBy: Map<string, string>
  now: () => number
  /** For the models offered; without it, state carries no list (the snapshot still does). */
  config?: () => Config
  /** The chain reactions under way go with the state. */
  chains?: Chains
  /** Whether Claude is signed in here. */
  signIn?: () => SignInInfo
}

export class Feed {
  private stateKey = ''
  private pending: Map<string, number> | null = null

  constructor(private readonly d: FeedDeps) {}

  /** The notifier sink. */
  record(text: string, notice: Notice): void {
    // Known from now, not from the next tick: it may be answered before that.
    if ('code' in notice) (this.pending ??= new Map()).set(notice.code, notice.job.id)
    this.publish(wireNotice(notice, { chats: this.d.chats, screens: this.d.config?.().remote.allowScreens }), text)
  }

  /** The machine is moving to another relay: apps save its address and follow. */
  relayMoved(url: string): void {
    this.publish({ type: 'relay', url }, `This machine now uses the relay at ${url}.`)
  }

  /** Sends a session what it missed after `since`, then the snapshot. */
  catchUp(session: HostSession, since: number, snapshot: Snapshot): void {
    for (const e of this.d.db.eventsAfter(since, REPLAY_LIMIT)) {
      session.send({ type: 'event', seq: e.seq, at: e.at, notice: JSON.parse(e.notice) as WireNotice, text: e.text })
    }
    session.send(snapshot)
  }

  state(): State {
    const running = this.d.store.running()
    const active = running[0] ?? null
    const waits = this.d.runner.waits()
    const { chats } = this.d
    return {
      type: 'state',
      paused: this.d.runner.paused,
      active: active ? jobInfo(active, { chats, brief: true }) : null,
      running: running.map(j => jobInfo(j, { chats, brief: true })),
      queued: this.d.store.queued().map(j => jobInfo(j, { chats, brief: true, waits })),
      limits: limitsInfo(this.d.runner.limits()),
      ...(this.d.config ? modelsForApps(this.d.config()) : {}),
      ...(this.d.config && this.d.chains ? { chains: this.d.chains.running().map(chainInfo), chainSettings: this.d.config().chain } : {}),
      ...(this.d.signIn ? { signIn: this.d.signIn() } : {}),
    }
  }

  /** Call every few seconds. */
  tick(): void {
    const state = this.state()
    // The status line refreshes `updatedAt` constantly; only real changes are news.
    const key = JSON.stringify({ ...state, limits: { ...state.limits, updatedAt: undefined } })
    if (key !== this.stateKey) {
      const first = this.stateKey === ''
      this.stateKey = key
      if (!first) this.d.broadcast(state)
    }

    const pendingNow = new Map(this.d.store.pendingApprovals().map(a => [a.code, a.jobId]))
    for (const [code, job] of this.pending ?? []) {
      if (pendingNow.has(code)) continue
      const a = this.d.store.getApproval(code)
      const status = a?.status === 'allowed' || a?.status === 'denied' || a?.status === 'answered' ? a.status : 'expired'
      const by = this.d.resolvedBy.get(code) ?? null
      this.d.resolvedBy.delete(code)
      const verb = { allowed: 'allowed', denied: 'declined', answered: 'answered', expired: 'expired' }[status]
      this.publish({ type: 'resolved', code, job, status, by }, `#${job}'s request ${code} was ${verb}${by ? ` from ${by}` : ''}.`)
    }
    this.pending = pendingNow
  }

  private publish(notice: WireNotice, text: string): void {
    const at = this.d.now()
    const seq = this.d.db.addEvent(at, JSON.stringify(notice), text)
    this.d.broadcast({ type: 'event', seq, at, notice, text })
  }
}
