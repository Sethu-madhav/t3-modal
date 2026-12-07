/**
 * A test client that speaks to a proxy as T3 Code v0.1.10 does: it asks for a ticket, opens the RPC
 * socket with T3 Code's query, sends Effect RPC requests and pings, and acks each chunk unless told
 * not to. The frames are `RequestEncoded`, `AckEncoded`, `InterruptEncoded` and `Ping` from effect
 * 4.1.3's `rpc/RpcMessage.ts`.
 */

/** A frame from the proxy, as parsed JSON. */
export type ServerFrame = { _tag: string; requestId?: string; values?: unknown[]; exit?: { _tag: string; value?: unknown; cause?: unknown[] } };

export type T3CodeSocket = {
  /** Every frame received, in order. */
  readonly frames: ServerFrame[];
  readonly opened: Promise<boolean>;
  readonly closed: Promise<{ code: number; reason: string }>;
  /** Sends a request and answers its id. */
  request(tag: string, payload?: Record<string, unknown>): string;
  ack(requestId: string): void;
  interrupt(requestId: string): void;
  ping(): void;
  /** Sends a frame as it is. */
  sendRaw(frame: string | Uint8Array): void;
  /** The items of every chunk for the request so far. */
  items(requestId: string): unknown[];
  /** The request's exit, once it came. */
  exit(requestId: string): ServerFrame["exit"] | undefined;
  /** Waits up to 2 s for a frame that passes the check. */
  next(check: (frame: ServerFrame) => boolean): Promise<ServerFrame>;
  close(): void;
};

/** The query T3 Code v0.1.10 puts on its RPC socket, besides the ticket. */
export const T3_CODE_SOCKET_PARAMS = { connectionMethod: "direct", orchestrationProtocol: "2", frameParts: "1" };

/** A ticket from the proxy, as T3 Code asks for one. Throws on any answer but 200. */
export async function proxyTicket(base: string, token: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/websocket-ticket/rpc`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  if (res.status !== 200) throw new Error(`the ticket request answered ${res.status}`);
  return ((await res.json()) as { ticket: string }).ticket;
}

/** Opens T3 Code's RPC socket to the proxy with a ticket. `autoAck: false` leaves every ack to the test. */
export function openT3CodeSocket(port: number, ticket: string, opts: { autoAck?: boolean } = {}): T3CodeSocket {
  const autoAck = opts.autoAck ?? true;
  const url = new URL(`ws://127.0.0.1:${port}/ws`);
  for (const [name, value] of Object.entries(T3_CODE_SOCKET_PARAMS)) url.searchParams.set(name, value);
  url.searchParams.set("wsTicket", ticket);
  const ws = new WebSocket(url.toString(), { headers: { Origin: "t3code://app" } } as unknown as string[]);
  const frames: ServerFrame[] = [];
  const waiters: Array<{ check: (frame: ServerFrame) => boolean; resolve: (frame: ServerFrame) => void }> = [];
  let nextId = 1;
  const send = (frame: unknown): void => ws.send(JSON.stringify(frame));
  ws.addEventListener("message", (event) => {
    const parsed = JSON.parse(String(event.data)) as ServerFrame | ServerFrame[];
    for (const frame of Array.isArray(parsed) ? parsed : [parsed]) {
      frames.push(frame);
      if (frame._tag === "Chunk" && autoAck) send({ _tag: "Ack", requestId: frame.requestId });
      for (const waiter of [...waiters]) {
        if (waiter.check(frame)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(frame);
        }
      }
    }
  });
  let wasOpen = false;
  const opened = new Promise<boolean>((resolve) => {
    ws.addEventListener("open", () => {
      wasOpen = true;
      resolve(true);
    });
    ws.addEventListener("close", () => resolve(wasOpen));
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason }));
  });
  return {
    frames,
    opened,
    closed,
    request(tag, payload = {}) {
      const id = String(nextId++);
      send({ _tag: "Request", id, tag, payload, headers: [] });
      return id;
    },
    ack: (requestId) => send({ _tag: "Ack", requestId }),
    interrupt: (requestId) => send({ _tag: "Interrupt", requestId }),
    ping: () => send({ _tag: "Ping" }),
    sendRaw: (frame) => ws.send(frame),
    items: (requestId) => frames.filter((f) => f._tag === "Chunk" && f.requestId === requestId).flatMap((f) => f.values ?? []),
    exit: (requestId) => frames.find((f) => f._tag === "Exit" && f.requestId === requestId)?.exit,
    next(check) {
      const found = frames.find(check);
      if (found !== undefined) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const waiter = { check, resolve };
        waiters.push(waiter);
        setTimeout(() => {
          const at = waiters.indexOf(waiter);
          if (at === -1) return;
          waiters.splice(at, 1);
          reject(new Error("no such frame within 2 s"));
        }, 2_000);
      });
    },
    close: () => ws.close(),
  };
}
