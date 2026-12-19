/**
 * Held waits for group MCP (group_wait, plan §8 / §9.3 #9) woken by PostgreSQL LISTEN/NOTIFY on GROUP_EVENTS_CHANNEL.
 *
 * - A wait registers interest in its (tenant, group) key BEFORE it reads the database, so an event that commits between
 *   "read, found nothing" and "start waiting" fires the registered waiter instead of being lost.
 * - A notification is only a hint: the waiter always re-reads from its cursor, and it also rescans on a timer, so a
 *   dropped LISTEN connection or a missed notification delays a wake by at most one rescan; it never loses an event.
 * - The LISTEN connection is opened lazily when the first waiter arrives, re-established with backoff when it drops
 *   (every waiter rescans after a reconnect, which picks up what was committed while nobody listened), and released once
 *   no waiter has been registered for idleMs.
 */
import { GROUP_EVENTS_CHANNEL } from './store.js';

export const LISTEN_APPLICATION_NAME = 'superagent_group_listen';

/** The subset of a pg client the listener needs. A pg.PoolClient fits. */
export interface GroupListenClient {
  query(sql: string): Promise<unknown>;
  on(event: 'notification', listener: (msg: { channel: string; payload?: string }) => void): unknown;
  on(event: 'error' | 'end', listener: (err?: Error) => void): unknown;
  release(destroy?: boolean | Error): void;
}

export interface HubOptions {
  /** Opens a dedicated connection for LISTEN. Without it the hub only rescans on a timer (memory store, dev). */
  connect?: () => Promise<GroupListenClient>;
  /** Release the LISTEN connection after this long without any waiter. */
  idleMs?: number;
  /** Rescan period while LISTEN is up (safety net) and while it is not (the only wake source then). */
  rescanListeningMs?: number;
  rescanPollingMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  log?: (o: Record<string, unknown>) => void;
}

export interface HubStats {
  waiters: number;
  listening: boolean;
  connects: number;
  releases: number;
  notifications: number;
}

type Fire = (why: 'notify' | 'rescan') => void;
const keyOf = (tenantId: string, groupId: string) => `${tenantId}\u0000${groupId}`;

export interface WaitOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Test hook: runs after the first (empty) check, before the wait starts. */
  afterFirstCheck?: () => Promise<void>;
}

export class GroupEventHub {
  private readonly waiters = new Map<string, Set<Fire>>();
  private count = 0;
  private client: GroupListenClient | null = null;
  private connecting: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly stats_: HubStats = { waiters: 0, listening: false, connects: 0, releases: 0, notifications: 0 };

  constructor(private readonly opts: HubOptions = {}) {}

  stats(): HubStats { return { ...this.stats_, waiters: this.count, listening: this.client !== null }; }

  /**
   * Runs check() until it returns a value, a notification/rescan finds one, the timeout passes or the signal aborts.
   * Returns { value } or { value: null } on timeout/abort. The waiter is always unregistered on return.
   */
  async wait<R>(tenantId: string, groupId: string, check: () => Promise<R | null>, o: WaitOptions): Promise<{ value: R | null; wakes: number; timedOut: boolean }> {
    const key = keyOf(tenantId, groupId);
    let pending = false;
    let kick: (() => void) | null = null;
    const fire: Fire = () => { pending = true; kick?.(); };
    this.add(key, fire);
    let wakes = 0;
    try {
      let value = await check();
      if (value !== null) return { value, wakes, timedOut: false };
      if (o.afterFirstCheck) await o.afterFirstCheck();
      const deadline = Date.now() + o.timeoutMs;
      for (;;) {
        if (o.signal?.aborted) return { value: null, wakes, timedOut: false };
        if (!pending) {
          const left = deadline - Date.now();
          if (left <= 0) return { value: null, wakes, timedOut: true };
          const rescan = this.client ? (this.opts.rescanListeningMs ?? 15_000) : (this.opts.rescanPollingMs ?? 1_000);
          await new Promise<void>((resolve) => {
            const done = () => { clearTimeout(t); o.signal?.removeEventListener('abort', done); kick = null; resolve(); };
            const t = setTimeout(done, Math.min(left, rescan));
            kick = done;
            o.signal?.addEventListener('abort', done, { once: true });
          });
          if (o.signal?.aborted) return { value: null, wakes, timedOut: false };
        }
        pending = false;
        wakes++;
        value = await check();
        if (value !== null) return { value, wakes, timedOut: false };
      }
    } finally {
      this.remove(key, fire);
    }
  }

  /** Route one notification. Payload: {"t":tenant,"g":group,...}; anything else is ignored. */
  onNotification(channel: string, payload: string | undefined): void {
    if (channel !== GROUP_EVENTS_CHANNEL || !payload) return;
    this.stats_.notifications++;
    try {
      const p = JSON.parse(payload) as { t?: unknown; g?: unknown };
      if (typeof p.t !== 'string' || typeof p.g !== 'string') return;
      for (const fire of [...(this.waiters.get(keyOf(p.t, p.g)) ?? [])]) fire('notify');
    } catch { /* not ours */ }
  }

  wakeAll(): void { for (const set of [...this.waiters.values()]) for (const fire of [...set]) fire('rescan'); }

  /** Kick waiters for one group (memory-store task events, or after a local write). */
  wakeGroup(tenantId: string, groupId: string): void {
    for (const fire of [...(this.waiters.get(keyOf(tenantId, groupId)) ?? [])]) fire('notify');
  }

  /** Releases the LISTEN connection and stops reconnecting (shutdown, tests). */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.dropClient();
    await this.connecting?.catch(() => undefined);
    this.dropClient();
  }

  // ------------------------------------------------------------------ internals

  private add(key: string, fire: Fire) {
    let set = this.waiters.get(key);
    if (!set) this.waiters.set(key, (set = new Set()));
    set.add(fire);
    this.count++;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    this.ensureListening();
  }

  private remove(key: string, fire: Fire) {
    const set = this.waiters.get(key);
    if (set?.delete(fire)) this.count--;
    if (set && set.size === 0) this.waiters.delete(key);
    if (this.count === 0 && !this.idleTimer && this.opts.connect) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        if (this.count === 0) this.dropClient();
      }, this.opts.idleMs ?? 30_000);
      this.idleTimer.unref?.();
    }
  }

  private dropClient() {
    const c = this.client;
    if (!c) return;
    this.client = null;
    this.stats_.releases++;
    try { c.release(true); } catch { /* already gone */ }
  }

  private ensureListening() {
    if (!this.opts.connect || this.stopped || this.client || this.connecting) return;
    this.connecting = this.listenLoop().finally(() => { this.connecting = null; });
  }

  /** Connects with backoff while waiters remain; returns once LISTEN is up (or nobody waits any more). */
  private async listenLoop(): Promise<void> {
    const log = this.opts.log ?? ((o) => console.log(JSON.stringify(o)));
    let backoff = this.opts.minBackoffMs ?? 500;
    while (!this.stopped && this.count > 0) {
      let c: GroupListenClient | null = null;
      try {
        c = await this.opts.connect!();
        if (this.stopped || this.count === 0) { c.release(true); return; }
        const client = c;
        const lost = () => {
          if (this.client !== client) return;
          this.client = null;
          this.stats_.releases++;
          try { client.release(true); } catch { /* already gone */ }
          // Anything committed while nobody listened is found by the rescan; reconnect if someone still waits.
          this.wakeAll();
          this.ensureListening();
        };
        client.on('error', (err) => { log({ msg: 'group listen connection error', error: err?.message }); lost(); });
        client.on('end', () => lost());
        client.on('notification', (msg) => this.onNotification(msg.channel, msg.payload));
        await client.query(`SET application_name = '${LISTEN_APPLICATION_NAME}'`);
        await client.query(`LISTEN ${GROUP_EVENTS_CHANNEL}`);
        this.client = client;
        this.stats_.connects++;
        this.wakeAll(); // events committed before LISTEN took effect
        return;
      } catch (error) {
        if (c) { try { c.release(true); } catch { /* already gone */ } }
        log({ msg: 'group listen connect failed; retrying', error: error instanceof Error ? error.message : String(error), backoffMs: backoff });
        await new Promise((r) => setTimeout(r, backoff).unref?.());
        backoff = Math.min(backoff * 2, this.opts.maxBackoffMs ?? 15_000);
      }
    }
  }
}

let hub = new GroupEventHub();
/** Production binds a hub with a LISTEN connection at start-up (src/index.ts); tests may bind their own. */
export function bindGroupEventHub(next: GroupEventHub): GroupEventHub { const prev = hub; hub = next; return prev; }
export function groupEventHub(): GroupEventHub { return hub; }
