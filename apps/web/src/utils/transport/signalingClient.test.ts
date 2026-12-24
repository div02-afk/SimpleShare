import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignalingClient } from "./signalingClient";

function createMockSocket() {
  const handlers = new Map<string, () => void>();

  return {
    join: vi.fn(),
    emit: vi.fn(),
    ping: vi.fn(),
    on: vi.fn((event: string, handler: () => void) => {
      handlers.set(event, handler);
    }),
    reconnect: vi.fn(),
    disconnect: vi.fn(),
    trigger(event: string) {
      handlers.get(event)?.();
    },
  };
}

function setup() {
  let now = 1000;
  const socket = createMockSocket();
  const client = new SignalingClient({
    socketFactory: () => socket,
    fetchImplementation: vi.fn(),
    now: () => now,
  });
  const onStatus = vi.fn();
  const onLatency = vi.fn();
  client.onStatusChange(onStatus);
  client.onLatencyChange(onLatency);

  return {
    socket,
    client,
    onStatus,
    onLatency,
    pass(ms: number) {
      now += ms;
      vi.advanceTimersByTime(ms);
    },
  };
}

describe("SignalingClient", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("requests room IDs and ICE servers with a bound global fetch", async () => {
    const iceServers = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async function (this: unknown, url: string) {
        expect(this).toBe(globalThis);
        return url.endsWith("/random")
          ? new Response("ab12")
          : Response.json(iceServers);
      })
    );
    const client = new SignalingClient();

    await expect(client.fetchRoomId()).resolves.toBe("ab12");
    await expect(client.fetchIceServers()).resolves.toEqual(iceServers);
  });

  it("explains failed requests", async () => {
    const fetchImplementation = vi.fn();
    const client = new SignalingClient({ fetchImplementation });

    fetchImplementation.mockResolvedValueOnce(new Response("", { status: 500 }));
    await expect(client.fetchIceServers()).rejects.toThrow(
      /signaling server .* responded with status 500/
    );

    fetchImplementation.mockRejectedValueOnce(new Error("Network down"));
    await expect(client.fetchRoomId()).rejects.toThrow(
      /Unable to reach the signaling server .* Network down/
    );
  });

  it("keeps sending heartbeats with the browser's own timers", () => {
    // Browsers reject timers called as methods of another object; jsdom doesn't.
    const startInterval = globalThis.setInterval;
    vi.stubGlobal("setInterval", function (this: unknown, ...args: never[]) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      return (startInterval as (...a: never[]) => unknown)(...args);
    });
    const { socket, client, pass } = setup();

    socket.trigger("connect");
    pass(10_000);
    expect(socket.ping).toHaveBeenCalledTimes(3);

    client.dispose();
    pass(10_000);
    expect(socket.ping).toHaveBeenCalledTimes(3);
  });

  it("reports the status and latency of the connection", () => {
    const { socket, client, onStatus, onLatency, pass } = setup();

    socket.trigger("connect");
    pass(120);
    socket.trigger("pong");
    expect(onLatency).toHaveBeenLastCalledWith(120);

    socket.trigger("disconnect");
    expect(onLatency).toHaveBeenLastCalledWith(null);
    socket.trigger("connect");
    client.dispose();
    expect(onStatus.mock.calls.flat()).toEqual([
      "connected",
      "degraded",
      "connected",
      "disconnected",
    ]);
  });

  it("replaces a connection that stopped answering", () => {
    const { socket, pass } = setup();
    socket.trigger("connect");
    pass(5000);
    socket.trigger("pong");
    pass(14_000);
    expect(socket.reconnect).not.toHaveBeenCalled();

    pass(1000);
    expect(socket.reconnect).toHaveBeenCalledTimes(1);
  });

  it("does not mistake slow timers in a background tab for a dead connection", () => {
    const { socket, pass } = setup();
    socket.trigger("connect");
    for (let minute = 0; minute < 5; minute += 1) {
      socket.trigger("pong");
      vi.setSystemTime(Date.now() + 55_000);
      pass(5000);
    }
    expect(socket.reconnect).not.toHaveBeenCalled();
  });
});
