/**
 * A small client for T3's RPC socket, enough for the capture to read the first items of a stream
 * (implementation.md §10.4). T3 speaks Effect RPC with JSON frames. The frame shapes below copy
 * `RequestEncoded`, `AckEncoded`, `InterruptEncoded`, `ResponseChunkEncoded` and
 * `ResponseExitEncoded` from effect 4.1.3's `rpc/RpcMessage.ts`, since the service can't load
 * `effect` itself. The payloads and items come from T3's own contracts.
 */
import type {
  AuthAccessStreamEvent,
  OrchestrationV2SubscribeThreadInput,
  OrchestrationV2ThreadStreamItem,
  ServerConfigStreamEvent,
  ServerLifecycleStreamEvent,
  TerminalMetadataStreamEvent,
} from "@t3tools/contracts";

/** The stream methods the capture calls, with the payload each takes and the items it sends. */
export type RpcStreams = {
  subscribeServerConfig: {
    payload: { environmentThemes?: boolean; usageLimitSources?: boolean; usageLimitsCommand?: boolean };
    item: typeof ServerConfigStreamEvent.Encoded;
  };
  subscribeServerLifecycle: { payload: Record<string, never>; item: typeof ServerLifecycleStreamEvent.Encoded };
  subscribeAuthAccess: { payload: Record<string, never>; item: typeof AuthAccessStreamEvent.Encoded };
  subscribeTerminalMetadata: { payload: Record<string, never>; item: typeof TerminalMetadataStreamEvent.Encoded };
  "orchestration.subscribeThread": {
    payload: typeof OrchestrationV2SubscribeThreadInput.Encoded;
    item: typeof OrchestrationV2ThreadStreamItem.Encoded;
  };
};

type RequestFrame = { _tag: "Request"; id: string; tag: string; payload: unknown; headers: ReadonlyArray<[string, string]> };
type AckFrame = { _tag: "Ack"; requestId: string };
type InterruptFrame = { _tag: "Interrupt"; requestId: string };
type ClientFrame = RequestFrame | AckFrame | InterruptFrame;

type ChunkFrame = { _tag: "Chunk"; requestId: string; values: unknown[] };
type ExitFrame = { _tag: "Exit"; requestId: string; exit: { _tag: "Success" | "Failure"; value?: unknown; cause?: unknown } };

/** Why reading a stream failed. The message never holds T3's payloads. */
export class RpcStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RpcStreamError";
  }
}

export type RpcConnection = {
  /**
   * Sends a stream request and collects its items, acking each chunk, until `done` says the
   * collected items are enough. Then it interrupts the stream. Items in the same chunk past that
   * point are dropped.
   */
  collect<M extends keyof RpcStreams>(
    method: M,
    payload: RpcStreams[M]["payload"],
    done: (item: RpcStreams[M]["item"]) => boolean,
  ): Promise<Array<RpcStreams[M]["item"]>>;
  /** Closes the socket. Every collect still running fails. */
  close(): void;
};

type Pending = {
  items: unknown[];
  done: (item: never) => boolean;
  resolve: (items: unknown[]) => void;
  reject: (err: Error) => void;
};

/** Wraps an open WebSocket to T3's /ws. The socket must already be open. */
export function rpcConnection(socket: WebSocket): RpcConnection {
  const pending = new Map<string, Pending>();
  let nextId = 1;
  let closed = false;

  // Bun drops a frame sent on a closing or closed socket without throwing.
  const send = (frame: ClientFrame): void => socket.send(JSON.stringify(frame));
  const failAll = (why: string): void => {
    closed = true;
    for (const [id, p] of pending) {
      pending.delete(id);
      p.reject(new RpcStreamError(why));
    }
  };
  const onChunk = (frame: ChunkFrame): void => {
    const p = pending.get(String(frame.requestId));
    if (p === undefined) return;
    for (const value of frame.values) {
      p.items.push(value);
      if (p.done(value as never)) {
        pending.delete(String(frame.requestId));
        send({ _tag: "Interrupt", requestId: String(frame.requestId) });
        p.resolve(p.items);
        return;
      }
    }
    // T3 sends the next chunk only after this one is acked.
    send({ _tag: "Ack", requestId: String(frame.requestId) });
  };
  const onExit = (frame: ExitFrame): void => {
    const p = pending.get(String(frame.requestId));
    if (p === undefined) return;
    pending.delete(String(frame.requestId));
    p.reject(new RpcStreamError(frame.exit._tag === "Success" ? "the stream ended before its items came" : "T3 failed the stream"));
  };

  socket.addEventListener("message", (event) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(event.data));
    } catch {
      return;
    }
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
      const frame = message as { _tag?: unknown };
      if (frame._tag === "Chunk") onChunk(frame as ChunkFrame);
      else if (frame._tag === "Exit") onExit(frame as ExitFrame);
      // A Defect names no request, so it fails every call on the socket rather than leave them to the deadline.
      else if (frame._tag === "Defect") failAll("T3 sent a defect");
    }
  });
  socket.addEventListener("close", () => failAll("the RPC socket closed"));

  return {
    collect(method, payload, done) {
      if (closed) return Promise.reject(new RpcStreamError("the RPC socket closed"));
      const id = String(nextId++);
      return new Promise((resolve, reject) => {
        pending.set(id, {
          items: [],
          done: done as (item: never) => boolean,
          resolve: resolve as (items: unknown[]) => void,
          reject,
        });
        send({ _tag: "Request", id, tag: method, payload, headers: [] });
      });
    },
    close() {
      failAll("the RPC socket closed");
      socket.close(1000);
    },
  };
}
