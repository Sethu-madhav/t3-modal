/**
 * The server side of one T3 Code RPC socket that the capture answers while the machine sleeps
 * (implementation.md §10.4). It speaks Effect RPC as T3 v0.1.10 does: a stream's items go one per
 * Chunk, the next waits for T3 Code's Ack, an Interrupt ends the stream, and a Ping gets a Pong. The
 * frames are `ResponseChunkEncoded`, `ResponseExitEncoded` and `Pong` from effect 4.1.3's
 * `rpc/RpcMessage.ts`. It logs nothing, so a call T3 Code retries every 250 ms adds no log lines.
 */
import { machineAsleepMessage } from "../messages.ts";
import type { Capture } from "./capture-store.ts";
import { answerFromCapture } from "./replay.ts";

export type ReplaySocketOptions = {
  capture: Capture;
  machineName: string;
  /** Sends one frame to T3 Code. */
  send(frame: string): void;
};

export type ReplaySocket = {
  /** Takes one frame from T3 Code. */
  receive(frame: string | Uint8Array): void;
};

/** A stream still sending its items. */
type OpenStream = { items: unknown[]; next: number; end: boolean };

export function startReplaySocket(opts: ReplaySocketOptions): ReplaySocket {
  const streams = new Map<string, OpenStream>();
  const send = (frame: unknown): void => opts.send(JSON.stringify(frame));
  const exit = (requestId: string, value: unknown): void => send({ _tag: "Exit", requestId, exit: { _tag: "Success", value } });

  /** Sends the stream's next item, or its exit once every item went and it ends. */
  const sendNext = (requestId: string): void => {
    const stream = streams.get(requestId);
    if (stream === undefined) return;
    if (stream.next < stream.items.length) {
      send({ _tag: "Chunk", requestId, values: [stream.items[stream.next]] });
      stream.next += 1;
      return;
    }
    if (stream.end) {
      streams.delete(requestId);
      exit(requestId, null);
    }
  };

  /**
   * The answer to a call only the machine can answer. A command fails with the dispatch's own error,
   * whose message T3 Code shows in the thread. Any other method fails with a defect, which decodes
   * whatever the method's error type, and T3 Code reads its message the same way.
   */
  const refuse = (requestId: string, tag: string, payload: Record<string, unknown>): void => {
    const message = machineAsleepMessage(opts.machineName);
    const cause =
      tag === "orchestration.dispatchCommand" && typeof payload.commandId === "string" && typeof payload.type === "string"
        ? { _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", commandId: payload.commandId, commandType: payload.type, message } }
        : { _tag: "Die", defect: { name: "MachineAsleepError", message } };
    send({ _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [cause] } });
  };

  const onMessage = (message: { _tag?: unknown; id?: unknown; requestId?: unknown; tag?: unknown; payload?: unknown }): void => {
    switch (message._tag) {
      case "Ping":
        send({ _tag: "Pong" });
        return;
      case "Ack":
        sendNext(String(message.requestId));
        return;
      case "Interrupt": {
        const requestId = String(message.requestId);
        if (streams.delete(requestId)) send({ _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: null }] } });
        return;
      }
      case "Request": {
        const requestId = String(message.id);
        const tag = String(message.tag);
        const payload = typeof message.payload === "object" && message.payload !== null ? (message.payload as Record<string, unknown>) : {};
        const answer = answerFromCapture(opts.capture, tag, payload);
        if (answer.kind === "exit") {
          exit(requestId, answer.value);
        } else if (answer.kind === "stream") {
          streams.set(requestId, { items: answer.items, next: 0, end: answer.end });
          sendNext(requestId);
        } else {
          // Part A answers both kinds alike. Part B wakes the machine for needsMachine.
          refuse(requestId, tag, payload);
        }
      }
    }
  };

  return {
    receive(frame) {
      if (typeof frame !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(frame);
      } catch {
        return;
      }
      for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
        if (typeof message === "object" && message !== null) onMessage(message);
      }
    },
  };
}
