import { beforeEach, describe, expect, it, vi } from "vitest";
import { SignalingClient } from "./signalingClient";

const mockIceServers: RTCIceServer[] = [
  { urls: ["stun:stun.cloudflare.com:3478"] },
];

function createMockSocket() {
  const handlers = new Map<string, (...args: unknown[]) => void>();

  return {
    connected: false,
    join: vi.fn(),
    emit: vi.fn(),
    ping: vi.fn(),
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, handler);
    }),
    off: vi.fn((event: string) => {
      handlers.delete(event);
    }),
    disconnect: vi.fn(),
    trigger(event: string, payload?: unknown) {
      handlers.get(event)?.(payload);
    },
  };
}

describe("SignalingClient", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("does not create a socket during room-id fetch", async () => {
    const socketFactory = vi.fn(() => {
      return createMockSocket();
    });
    const fetchImplementation = vi.fn(async () => {
      return {
        ok: true,
        text: async () => "room-123",
      } as Response;
    });

    const client = new SignalingClient({
      socketFactory: socketFactory as never,
      fetchImplementation,
    });

    await expect(client.fetchRoomId()).resolves.toBe("room-123");
    expect(socketFactory).not.toHaveBeenCalled();
  });

  it("uses a bound global fetch by default", async () => {
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.fn(async () => {
      return {
        ok: true,
        text: async () => "room-456",
      } as Response;
    });
    globalThis.fetch = fetchSpy as typeof fetch;

    try {
      const client = new SignalingClient();
      await expect(client.fetchRoomId()).resolves.toBe("room-456");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fetches ICE servers without creating a socket", async () => {
    const socketFactory = vi.fn(() => {
      return createMockSocket();
    });
    const fetchImplementation = vi.fn(async () => {
      return {
        ok: true,
        json: async () => mockIceServers,
      } as Response;
    });

    const client = new SignalingClient({
      socketFactory: socketFactory as never,
      fetchImplementation,
    });

    await expect(client.fetchIceServers()).resolves.toEqual(mockIceServers);
    expect(socketFactory).not.toHaveBeenCalled();
  });

  it("throws a clear error when ICE server fetch returns non-ok", async () => {
    const client = new SignalingClient({
      fetchImplementation: vi.fn(async () => {
        return {
          ok: false,
          status: 500,
          statusText: "Server Error",
        } as Response;
      }),
    });

    await expect(client.fetchIceServers()).rejects.toThrow(
      "Unable to request ICE servers from the signaling server"
    );
  });

  it("throws a clear error when ICE server fetch fails over the network", async () => {
    const client = new SignalingClient({
      fetchImplementation: vi.fn(async () => {
        throw new Error("Network down");
      }),
    });

    await expect(client.fetchIceServers()).rejects.toThrow(
      "Unable to reach the signaling server"
    );
  });

  it("creates the socket lazily when subscribing or emitting", () => {
    const socket = createMockSocket();
    const socketFactory = vi.fn(() => socket as never);
    const client = new SignalingClient({
      socketFactory: socketFactory as never,
      fetchImplementation: vi.fn(),
    });

    client.on("room-ready", vi.fn());
    client.joinRoom({ room: "room-123", role: "sender" });

    expect(socketFactory).toHaveBeenCalledTimes(1);
    expect(socket.on).toHaveBeenCalledWith("room-ready", expect.any(Function));
    expect(socket.join).toHaveBeenCalledWith({
      room: "room-123",
      role: "sender",
    });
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

    try {
      const socket = createMockSocket();
      const client = new SignalingClient({
        socketFactory: () => socket as never,
        fetchImplementation: vi.fn(),
      });
      client.joinRoom({ room: "room-123", role: "sender" });
      socket.connected = true;
      socket.trigger("connect");
      vi.advanceTimersByTime(10_000);

      expect(socket.ping).toHaveBeenCalledTimes(3);
      client.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("tracks websocket latency and degraded status through heartbeats", () => {
    let now = 1000;
    const socket = createMockSocket();
    const client = new SignalingClient({
      socketFactory: () => socket as never,
      fetchImplementation: vi.fn(),
      now: () => now,
      timerApi: {
        setInterval,
        clearInterval,
        setTimeout,
        clearTimeout,
      },
    });
    const statuses: string[] = [];
    const latencies: Array<number | null> = [];

    client.onSignalingStatusChange((status) => {
      statuses.push(status);
    });
    client.onLatencyChange((latency) => {
      latencies.push(latency);
    });

    client.joinRoom({ room: "room-123", role: "sender" });
    socket.connected = true;
    socket.trigger("connect");

    expect(socket.ping).toHaveBeenCalledTimes(1);

    now = 1120;
    socket.trigger("pong");

    expect(latencies[latencies.length - 1]).toBe(120);

    vi.advanceTimersByTime(15000);
    expect(statuses).toContain("degraded");

    socket.connected = false;
    socket.trigger("disconnect");
    expect(statuses[statuses.length - 1]).toBe("disconnected");
  });
});
