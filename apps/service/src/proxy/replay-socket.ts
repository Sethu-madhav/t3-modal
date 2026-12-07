/**
 * The server side of one T3 Code RPC socket that the capture answers while the machine sleeps
 * (implementation.md §10.4). It speaks Effect RPC as T3 v0.1.10 does: a stream's items go one per
 * Chunk, the next waits for T3 Code's Ack, an Interrupt ends the stream, and a Ping gets a Pong. The
 * frames are `ResponseChunkEncoded`, `ResponseExitEncoded` and `Pong` from effect 4.1.3's
 * `rpc/RpcMessage.ts`. It logs nothing, so a call T3 Code retries every 250 ms adds no log lines.
 *
 * With a hold, a call only the machine can answer waits while the machine wakes (decisions 6 to 8 on
 * #30). The held calls then go to the woken T3 in order on 1 upstream socket, with T3 Code's own
 * request ids, and their answers pass back. A held stream isn't sent on, since T3 Code subscribes
 * again after the switch. Once the last answer is back, the socket switches T3 Code to the live machine.
 */
import { machineAsleepMessage, wakeFailedMessage, wakeTooSlowMessage } from "../messages.ts";
import type { Capture } from "./capture-store.ts";
import { answerFromCapture, isSubscription } from "./replay.ts";
import type { WakeOutcome } from "./wake.ts";

/** The proxy's socket to the woken T3 for the held calls. */
export type UpstreamLink = {
  send(frame: string): void;
  onFrame(listener: (frame: string) => void): void;
  /** Called when the socket closes. A close after the replay socket closed it is ignored. */
  onClose(listener: () => void): void;
  close(): void;
};

export type ReplayHold = {
  /** Wakes the machine for a call, or joins the running wake. */
  wakeFor(call: string): Promise<WakeOutcome>;
  /** Opens a socket to the woken T3. */
  openUpstream(): Promise<UpstreamLink>;
  /** Closes T3 Code's socket with 1012, so it reconnects to the live machine. */
  switchToLive(): void;
  /** How long a send may wait to go upstream, from its arrival. Defaults to 50 s, under T3 Code's 60 s. */
  sendDeadlineMs?: number;
  /** How long any other call may wait to go upstream, from its arrival. Defaults to 90 s. */
  callDeadlineMs?: number;
};

export type ReplaySocketOptions = {
  capture: Capture;
  machineName: string;
  /** Sends one frame to T3 Code. */
  send(frame: string): void;
  /** Without it, a call only the machine can answer is refused, and nothing wakes the machine. */
  hold?: ReplayHold;
};

export type ReplaySocket = {
  /** Takes one frame from T3 Code. */
  receive(frame: string | Uint8Array): void;
  /** True while calls wait for the machine or for T3's answers. The switch after a wake skips such a socket. */
  readonly holding: boolean;
  /** T3 Code's socket closed. Drops the held calls and closes the upstream socket. */
  close(): void;
};

/** A stream still sending its items. */
type OpenStream = { items: unknown[]; next: number; end: boolean };

/** A call waiting for the machine. */
type HeldCall = {
  requestId: string;
  tag: string;
  payload: Record<string, unknown>;
  /** The Request frame as T3 Code sent it, encoded again. */
  frame: string;
  /** A stream waits for the switch, and is never sent on. */
  stream: boolean;
  timer: ReturnType<typeof setTimeout>;
};

type Phase = "idle" | "waking" | "opening" | "open";

export function startReplaySocket(opts: ReplaySocketOptions): ReplaySocket {
  const streams = new Map<string, OpenStream>();
  const send = (frame: unknown): void => opts.send(JSON.stringify(frame));
  const exit = (requestId: string, value: unknown): void => send({ _tag: "Exit", requestId, exit: { _tag: "Success", value } });
  const hold = opts.hold;
  const sendDeadlineMs = hold?.sendDeadlineMs ?? 50_000;
  const callDeadlineMs = hold?.callDeadlineMs ?? 90_000;
  /** Calls waiting for the machine, in the order they came. */
  const held: HeldCall[] = [];
  /** Calls sent upstream whose Exit hasn't come back, by request id. */
  const forwarded = new Map<string, HeldCall>();
  let phase: Phase = "idle";
  let link: UpstreamLink | null = null;
  /** The forwarded call whose Exit the next held call waits for. */
  let inFlight: string | null = null;
  let closed = false;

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
   * Fails a call with this message. A command fails with the dispatch's own error, whose message
   * T3 Code shows in the thread. Any other method fails with a defect, which decodes whatever the
   * method's error type, and T3 Code reads its message the same way.
   */
  const fail = (requestId: string, tag: string, payload: Record<string, unknown>, name: string, message: string): void => {
    const cause =
      tag === "orchestration.dispatchCommand" && typeof payload.commandId === "string" && typeof payload.type === "string"
        ? { _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", commandId: payload.commandId, commandType: payload.type, message } }
        : { _tag: "Die", defect: { name, message } };
    send({ _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [cause] } });
  };

  const failCall = (call: HeldCall, name: string, message: string): void => {
    clearTimeout(call.timer);
    fail(call.requestId, call.tag, call.payload, name, message);
  };

  /** Ends the hold: closes the upstream socket and switches T3 Code to the live machine, which answers the held streams. */
  const finish = (): void => {
    for (const call of held.splice(0)) clearTimeout(call.timer);
    const done = link;
    link = null;
    phase = "idle";
    done?.close();
    hold!.switchToLive();
  };

  /** Sends the next held call once the previous one's Exit came back, or finishes when none is left. */
  const pump = (): void => {
    if (phase !== "open" || inFlight !== null) return;
    const next = held.findIndex((call) => !call.stream);
    if (next === -1) {
      finish();
      return;
    }
    const call = held.splice(next, 1)[0]!;
    clearTimeout(call.timer);
    inFlight = call.requestId;
    forwarded.set(call.requestId, call);
    link!.send(call.frame);
  };

  const onUpstreamFrame = (frame: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame);
    } catch {
      return;
    }
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
      const { _tag, requestId } = (message ?? {}) as { _tag?: unknown; requestId?: unknown };
      if (typeof requestId !== "string" || !forwarded.has(requestId)) continue;
      send(message);
      if (_tag !== "Exit") continue;
      forwarded.delete(requestId);
      if (inFlight === requestId) inFlight = null;
    }
    pump();
  };

  /**
   * T3's socket dropped. The calls still held fail. A forwarded call T3 may have taken gets no answer,
   * so T3 Code counts the 1012 close as a lost socket and resends it with the same `commandId`, which
   * T3 answers from its receipt. A failure would make T3 Code put the draft back, and a resend from
   * the person would send the message twice.
   */
  const onUpstreamClose = (): void => {
    if (closed || link === null) return;
    const message = wakeFailedMessage(opts.machineName);
    for (const call of held.splice(0)) failCall(call, "WakeFailedError", message);
    forwarded.clear();
    inFlight = null;
    finish();
  };

  /** Opens the upstream socket for the held calls, or switches at once when only streams wait. */
  const connectUpstream = async (): Promise<void> => {
    if (!held.some((call) => !call.stream)) {
      finish();
      return;
    }
    phase = "opening";
    let opened: UpstreamLink;
    try {
      opened = await hold!.openUpstream();
    } catch {
      if (closed) return;
      for (const call of held.splice(0)) failCall(call, "WakeFailedError", wakeFailedMessage(opts.machineName));
      finish();
      return;
    }
    if (closed) {
      opened.close();
      return;
    }
    link = opened;
    phase = "open";
    opened.onFrame(onUpstreamFrame);
    opened.onClose(onUpstreamClose);
    pump();
  };

  /**
   * Starts the socket's wake, unless one runs. With the upstream open, a call is always in flight,
   * so a new one goes in turn after its Exit.
   */
  const wakeFor = (call: string): void => {
    if (phase !== "idle") return;
    phase = "waking";
    void hold!.wakeFor(call).then((outcome) => {
      if (closed) return;
      if (!outcome.ok) {
        phase = "idle";
        const name = outcome.code === "budget_exceeded" ? "BudgetExceededError" : "WakeFailedError";
        for (const call of held.splice(0)) failCall(call, name, outcome.message);
        return;
      }
      void connectUpstream();
    });
  };

  const holdCall = (requestId: string, tag: string, payload: Record<string, unknown>, frame: object): void => {
    const isSend = tag === "orchestration.dispatchCommand" && payload.type === "message.dispatch";
    const deadlineMs = isSend ? sendDeadlineMs : callDeadlineMs;
    const call: HeldCall = {
      requestId,
      tag,
      payload,
      frame: JSON.stringify(frame),
      stream: isSubscription(tag),
      // A call that hasn't gone upstream by its deadline never goes. The wake runs on for the others.
      timer: setTimeout(() => {
        const at = held.indexOf(call);
        if (at === -1) return;
        held.splice(at, 1);
        failCall(call, "WakeFailedError", wakeTooSlowMessage(opts.machineName, Math.round(deadlineMs / 1000)));
      }, deadlineMs),
    };
    held.push(call);
    wakeFor(tag === "orchestration.dispatchCommand" && typeof payload.type === "string" ? `${tag} ${payload.type}` : tag);
  };

  const onMessage = (message: { _tag?: unknown; id?: unknown; requestId?: unknown; tag?: unknown; payload?: unknown }): void => {
    switch (message._tag) {
      case "Ping":
        send({ _tag: "Pong" });
        return;
      case "Ack": {
        const requestId = String(message.requestId);
        if (forwarded.has(requestId)) link?.send(JSON.stringify(message));
        else sendNext(requestId);
        return;
      }
      case "Interrupt": {
        const requestId = String(message.requestId);
        if (forwarded.has(requestId)) {
          link?.send(JSON.stringify(message));
          return;
        }
        const at = held.findIndex((call) => call.requestId === requestId);
        if (at !== -1) clearTimeout(held.splice(at, 1)[0]!.timer);
        if (streams.delete(requestId) || at !== -1) {
          send({ _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: null }] } });
        }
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
        } else if (answer.kind === "needsMachine" && hold !== undefined) {
          holdCall(requestId, tag, payload, message);
        } else {
          fail(requestId, tag, payload, "MachineAsleepError", machineAsleepMessage(opts.machineName));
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
    get holding() {
      return phase !== "idle" || held.length > 0;
    },
    close() {
      closed = true;
      for (const call of held.splice(0)) clearTimeout(call.timer);
      const open = link;
      link = null;
      open?.close();
    },
  };
}
