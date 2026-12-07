import { monotonicMs } from '@birtalanrobert/clock';
import { CLOSE_SUPERSEDED } from './close-codes';
import { ChannelCursor } from './gaps';
import { parseFrame, type ClientFrame, type RealtimeEvent, type ServerFrame } from './wire';

export type ConnectionState = 'connecting' | 'live' | 'polling' | 'offline';

/** The longest a socket is waited for between attempts. */
const LONGEST_RETRY_MS = 30_000;

export interface ClientOptions {
  /** `wss://…` for the socket. The polling URL is derived unless given. */
  readonly url: string;
  /** Where the same events can be fetched over HTTP when a socket will not hold. */
  readonly pollUrl?: string;
  readonly channels: readonly string[];
  readonly onEvent: (event: RealtimeEvent) => void;
  /**
   * Told every time the connection changes, because a screen must be able to
   * say so. §5.10: a display that has gone quiet looks exactly like a kitchen
   * with no orders, and the difference has to be unmissable.
   */
  readonly onState?: (state: ConnectionState) => void;
  /**
   * Called when the server cannot replay far enough back.
   *
   * The honest answer to "you were away too long" is a reload, not a partial
   * replay — so this is the product's cue to fetch its own state again rather
   * than something this package can paper over.
   */
  readonly onResync?: (channel: string) => void;
  /** How often each side proves it is alive. */
  readonly heartbeatMs?: number;
  /** How often the fallback asks, when there is no socket. */
  readonly pollMs?: number;
  /**
   * Injected so tests need no browser and no timers of their own.
   *
   * Its readings are only compared with each other — how long since the
   * server was last heard from — so left out it is the monotonic clock, not
   * the installed time source: a fixed test clock would otherwise never let a
   * silent connection be noticed, and a clock moved forward would drop a
   * healthy one.
   */
  readonly now?: () => number;
  readonly socketFactory?: (url: string) => SocketLike;
  readonly fetch?: typeof globalThis.fetch;
}

/** The part of `WebSocket` this uses, so a test can supply its own. */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: ((this: unknown, event: unknown) => unknown) | null;
  onclose: ((this: unknown, event: unknown) => unknown) | null;
  onerror: ((this: unknown, event: unknown) => unknown) | null;
  onmessage: ((this: unknown, event: { data: unknown }) => unknown) | null;
}

/**
 * A connection that can prove what it has and has not seen.
 *
 * Three things make this worth a package rather than a `new WebSocket` in each
 * product: it **resumes from where it stood** rather than assuming it missed
 * nothing, it **says so loudly** when it cannot, and it **falls back to
 * polling** over the same protocol — built and tested rather than described,
 * because a fallback written after the thing it backs up is one nobody has
 * seen work.
 *
 * Framework-free, and its one dependency, `@birtalanrobert/clock`, has none of
 * its own. Four browser bundles import it.
 */
export class RealtimeClient {
  private socket: SocketLike | null = null;
  private state: ConnectionState = 'offline';
  private readonly cursor = new ChannelCursor();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private poller: ReturnType<typeof setInterval> | null = null;
  private retry = 0;
  private closed = false;
  private lastHeard = 0;

  constructor(private readonly options: ClientOptions) {}

  /** Where this client stands, for a product that wants to show it. */
  get connection(): ConnectionState {
    return this.state;
  }

  seenAt(channel: string): number {
    return this.cursor.seenAt(channel);
  }

  start(): void {
    this.closed = false;
    this.open();
  }

  stop(): void {
    this.closed = true;
    this.stopHeartbeat();
    this.stopPolling();
    this.socket?.close();
    this.socket = null;
    this.moveTo('offline');
  }

  private now(): number {
    return this.options.now?.() ?? monotonicMs();
  }

  private moveTo(state: ConnectionState): void {
    if (this.state === state) return;

    this.state = state;
    this.options.onState?.(state);
  }

  private open(): void {
    if (this.closed) return;

    /*
     * **Not while polling.** Once the fallback is running the page *is*
     * connected — over HTTP rather than over a socket — and the retry behind it
     * is background work. Reporting `connecting` for it left a seat map that
     * was updating perfectly saying "connecting…" for as long as it was open,
     * because every retry cycle moved the state back and the polling state only
     * ever showed for the instant between a socket dying and the next attempt.
     *
     * The state a product shows is the state it is in, which is the whole
     * reason `onState` exists.
     */
    if (!this.poller) this.moveTo('connecting');

    const make =
      this.options.socketFactory ?? ((url: string) => new WebSocket(url) as unknown as SocketLike);

    let socket: SocketLike;
    try {
      socket = make(this.options.url);
    } catch {
      // A URL a browser will not open at all — a mixed-content page, a blocked
      // scheme. Polling is the answer, and it is the same answer as a socket
      // that opens and immediately dies.
      this.fallBack();
      return;
    }

    this.socket = socket;

    socket.onopen = () => {
      this.retry = 0;
      this.lastHeard = this.now();
      this.stopPolling();
      this.moveTo('live');

      /*
       * The subscription carries **where this client stands**, so the server
       * sends what it missed. A reconnection that subscribed from now would
       * lose exactly the events that arrived while it was away — which is the
       * window a reconnection exists to cover.
       */
      this.send({ kind: 'subscribe', channels: this.options.channels, since: this.cursor.since() });
      this.startHeartbeat();
    };

    socket.onmessage = (message) => {
      this.lastHeard = this.now();

      const frame = parseFrame<ServerFrame>(String(message.data));
      if (!frame) return;

      this.receive(frame);
    };

    socket.onerror = () => socket.close();

    socket.onclose = (event) => {
      this.socket = null;
      this.stopHeartbeat();
      if (this.closed) return;

      this.fallBack((event as { code?: unknown } | null)?.code === CLOSE_SUPERSEDED);
    };
  }

  private receive(frame: ServerFrame): void {
    switch (frame.kind) {
      case 'welcome':
        for (const [channel, seq] of Object.entries(frame.channels)) {
          /*
           * Only for a channel this client has no position in, or stands at 0
           * in. A `welcome` that reset the cursor would throw away the resume it
           * just asked for. A client at 0 has been replayed everything the
           * channel carried before this frame arrives, so it still stands at 0
           * only if there was nothing — or if a server from before positions
           * of 0 answered it as a newcomer, and then this is where it must go.
           */
          if (this.cursor.seenAt(channel) === 0) this.cursor.start(channel, seq);
        }
        return;

      case 'event': {
        const verdict = this.cursor.offer(frame.event);
        if (verdict === 'take') this.options.onEvent(frame.event);
        if (verdict === 'gap') this.resync(frame.event.channel);
        return;
      }

      case 'gap':
        /*
         * The server cannot replay that far back, and says so. A silent partial
         * replay is the failure this package exists to prevent, so the client
         * is told to fetch its own state again rather than carrying on.
         */
        this.cursor.start(frame.channel, frame.from);
        this.options.onResync?.(frame.channel);
        return;

      case 'pong':
        return;
    }
  }

  /**
   * Asks for everything since where this client stands.
   *
   * Over the socket where there is one, because that is the cheap path — the
   * poll below is the same request over HTTP for a client that has no socket
   * at all.
   */
  private resync(channel: string): void {
    this.options.onResync?.(channel);
    this.send({ kind: 'subscribe', channels: [channel], since: this.cursor.since() });
  }

  private send(frame: ClientFrame): void {
    try {
      this.socket?.send(JSON.stringify(frame));
    } catch {
      // A socket that has died between the check and the write. `onclose` is
      // already on its way, and it owns the recovery.
    }
  }

  private startHeartbeat(): void {
    const every = this.options.heartbeatMs ?? 15_000;
    this.stopHeartbeat();

    this.heartbeat = setInterval(() => {
      /*
       * Both directions, and this is the half that matters. A TCP connection
       * can be open one way and dead the other for minutes: a display that is
       * receiving nothing looks exactly like a kitchen with no orders, and only
       * an unanswered ping tells them apart.
       */
      if (this.now() - this.lastHeard > every * 2) {
        this.socket?.close();
        return;
      }

      this.send({ kind: 'ping', at: this.now() });
    }, every);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  /**
   * Polling, and a socket attempt behind it.
   *
   * The order is deliberate: **polling starts immediately** and the socket is
   * retried in the background, so a venue whose network eats WebSockets — a
   * hotel, a corporate guest network, an ageing router — has a working display
   * rather than a spinner and an exponential backoff.
   *
   * A socket the server closed as **superseded** — another of the same key's
   * took its place — is asked for again only at the longest wait: at once, it
   * would close the next oldest in turn, and two of one person's pages would
   * take the socket from each other for as long as both were open.
   */
  private fallBack(superseded = false): void {
    if (this.closed) return;

    this.startPolling();

    this.retry += 1;
    const wait = superseded
      ? LONGEST_RETRY_MS
      : Math.min(LONGEST_RETRY_MS, 500 * 2 ** Math.min(this.retry, 6));

    setTimeout(() => {
      if (!this.closed && !this.socket) this.open();
    }, wait);
  }

  private startPolling(): void {
    if (this.poller) return;

    const url = this.options.pollUrl;
    if (!url) {
      this.moveTo('offline');
      return;
    }

    this.moveTo('polling');

    const ask = async () => {
      const doFetch = this.options.fetch ?? globalThis.fetch;

      try {
        const response = await doFetch(
          `${url}${url.includes('?') ? '&' : '?'}since=${encodeURIComponent(
            JSON.stringify(this.cursor.since()),
          )}&channels=${encodeURIComponent(this.options.channels.join(','))}`,
          { cache: 'no-store' },
        );

        if (!response.ok) return;

        const body = (await response.json()) as {
          events?: RealtimeEvent[];
          gaps?: string[];
          latest?: Record<string, number>;
        };

        for (const event of body.events ?? []) {
          const verdict = this.cursor.offer(event);
          if (verdict === 'take') this.options.onEvent(event);
          if (verdict === 'gap') this.options.onResync?.(event.channel);
        }

        /*
         * A channel the backlog could not serve from where this client stood:
         * start again from where it stands now, and tell the product — exactly
         * what a `gap` frame does over the socket.
         *
         * The poller used to ignore `gaps`. It kept its position, asked from it
         * again on the next poll, was told the same thing, and never delivered
         * another event on that channel — on the network the fallback exists
         * for, where the socket never comes back to repair it.
         */
        for (const channel of body.gaps ?? []) {
          this.cursor.start(channel, body.latest?.[channel] ?? 0);
          this.options.onResync?.(channel);
        }

        /*
         * Take a position in every channel that has none — where the channel
         * stands, **0 included**.
         *
         * **Without a position the fallback can never deliver anything.** A
         * client with none is joining, and `resume` answers it with `latest`
         * and no events, which is correct and deliberate. Without recording
         * that answer, the next poll joins again, and the one after that, for
         * ever: a page that polls perfectly and is never told a thing.
         *
         * **0 is a position.** A client that joined an empty channel has seen
         * nothing, and the next poll saying `0` is what gets it the channel's
         * first event. Leaving it with no position made that poll a join as
         * well, and a join is answered from now: the first event was stepped
         * over as history, and the page was never told.
         *
         * **After the events, and never over a position already held**, for the
         * same reason the socket path checks: seeding a channel that has just
         * been given a resume would throw that resume away. The one exception
         * is a position of 0 facing a channel that has moved on, which only a
         * server from before positions of 0 could answer with no events — so
         * such a client is not held at 0 for ever.
         */
        for (const [channel, latest] of Object.entries(body.latest ?? {})) {
          const joining = !this.cursor.has(channel);
          const leftBehind = this.cursor.seenAt(channel) === 0 && latest > 0;
          if (joining || leftBehind) this.cursor.start(channel, latest);
        }
      } catch {
        // The network is gone rather than merely hostile to sockets. Saying so
        // is the display's job, and it already knows: no events are arriving.
      }
    };

    void ask();
    this.poller = setInterval(() => void ask(), this.options.pollMs ?? 3_000);
  }

  private stopPolling(): void {
    if (this.poller) clearInterval(this.poller);
    this.poller = null;
  }
}
