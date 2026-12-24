import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomSocket } from "./roomSocket";

class FakeWebSocket {
  onopen: (() => void) | null = null;

  onmessage: ((event: { data: string }) => void) | null = null;

  onclose: (() => void) | null = null;

  send = vi.fn();

  close = vi.fn();

  constructor(readonly url: string) {}
}

function setup(serverAddress = "https://signalling.test") {
  const webSockets: FakeWebSocket[] = [];
  const socket = new RoomSocket(serverAddress, (url) => {
    const webSocket = new FakeWebSocket(url);
    webSockets.push(webSocket);
    return webSocket as unknown as WebSocket;
  });
  const onConnect = vi.fn();
  const onDisconnect = vi.fn();
  socket.on("connect", onConnect);
  socket.on("disconnect", onDisconnect);

  return { socket, webSockets, onConnect, onDisconnect };
}

describe("RoomSocket", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("connects to the room over the matching WebSocket protocol", () => {
    const secure = setup();
    secure.socket.join({ room: "ab12", role: "sender" });
    expect(secure.webSockets[0]?.url).toMatch(
      /^wss:\/\/signalling\.test\/rooms\/ab12\?role=sender&peer=[0-9a-f]{32}$/
    );

    const local = setup("http://localhost:3000");
    local.socket.join({ room: "ab12", role: "receiver" });
    expect(local.webSockets[0]?.url).toMatch(
      /^ws:\/\/localhost:3000\/rooms\/ab12\?role=receiver&peer=/
    );
  });

  it("dispatches server events and heartbeat replies", () => {
    const { socket, webSockets } = setup();
    const onRoomReady = vi.fn();
    const onPong = vi.fn();
    socket.on("room-ready", onRoomReady);
    socket.on("pong", onPong);
    socket.join({ room: "ab12", role: "sender" });
    webSockets[0]?.onopen?.();

    socket.ping();
    expect(webSockets[0]?.send).toHaveBeenCalledWith("ping");
    webSockets[0]?.onmessage?.({ data: "pong" });
    expect(onPong).toHaveBeenCalledTimes(1);

    const payload = { room: "ab12", peerId: "peer" };
    webSockets[0]?.onmessage?.({
      data: JSON.stringify({ event: "room-ready", payload }),
    });
    expect(onRoomReady).toHaveBeenCalledWith(payload);
  });

  it("keeps rejoining as the same client until it succeeds", () => {
    const { socket, webSockets, onConnect, onDisconnect } = setup();
    socket.join({ room: "ab12", role: "sender" });
    webSockets[0]?.onclose?.();
    expect(onDisconnect).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    webSockets[1]?.onopen?.();
    expect(onConnect).toHaveBeenCalledTimes(1);

    webSockets[1]?.onclose?.();
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    for (let attempt = 2; attempt < 12; attempt += 1) {
      vi.advanceTimersByTime(5000);
      expect(webSockets).toHaveLength(attempt + 1);
      webSockets[attempt]?.onclose?.();
    }

    expect(new Set(webSockets.map(({ url }) => url)).size).toBe(1);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it("does not deliver events once they are outdated", () => {
    const { socket, webSockets } = setup();
    socket.join({ room: "ab12", role: "sender" });
    socket.emit("ice-candidate", { meshId: 1, connectionId: 0, candidate: {} });
    webSockets[0]?.onopen?.();
    expect(webSockets[0]?.send).not.toHaveBeenCalled();
  });

  it("replaces a connection on request", () => {
    const { socket, webSockets, onDisconnect } = setup();
    const onPong = vi.fn();
    socket.on("pong", onPong);
    socket.join({ room: "ab12", role: "receiver" });
    webSockets[0]?.onopen?.();

    socket.reconnect(3000);
    expect(webSockets[0]?.close).toHaveBeenCalledWith(4000);
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    webSockets[0]?.onmessage?.({ data: "pong" });
    webSockets[0]?.onclose?.();
    expect(onPong).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2999);
    expect(webSockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(webSockets).toHaveLength(2);
  });

  it("stays away after disconnect()", () => {
    const { socket, webSockets } = setup();
    socket.join({ room: "ab12", role: "sender" });
    webSockets[0]?.onclose?.();
    socket.disconnect();
    vi.advanceTimersByTime(60_000);
    expect(webSockets).toHaveLength(1);
  });
});
