import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomSocket } from "./roomSocket";

class FakeWebSocket {
  readyState: number = WebSocket.CONNECTING;

  onopen: (() => void) | null = null;

  onmessage: ((event: { data: string }) => void) | null = null;

  onclose: (() => void) | null = null;

  send = vi.fn();

  close = vi.fn(() => this.fail());

  constructor(readonly url: string) {}

  open() {
    this.readyState = WebSocket.OPEN;
    this.onopen?.();
  }

  fail() {
    this.readyState = WebSocket.CLOSED;
    this.onclose?.();
  }
}

function setup(serverAddress = "https://signalling.test") {
  const webSockets: FakeWebSocket[] = [];
  const socket = new RoomSocket(serverAddress, (url) => {
    const webSocket = new FakeWebSocket(url);
    webSockets.push(webSocket);
    return webSocket as unknown as WebSocket;
  });

  return { socket, webSockets };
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
    expect(secure.webSockets[0]?.url).toBe(
      "wss://signalling.test/rooms/ab12?role=sender"
    );

    const local = setup("http://localhost:3000");
    local.socket.join({ room: "ab12", role: "receiver" });
    expect(local.webSockets[0]?.url).toBe(
      "ws://localhost:3000/rooms/ab12?role=receiver"
    );
  });

  it("retries the first connection and then delivers held events in order", () => {
    const { socket, webSockets } = setup();
    const onConnect = vi.fn();
    const onDisconnect = vi.fn();
    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.join({ room: "ab12", role: "sender" });
    socket.emit("receiver-finalizing", { room: "ab12" });
    socket.emit("transfer-complete", { room: "ab12" });

    webSockets[0]?.fail();
    vi.advanceTimersByTime(1000);
    webSockets[1]?.open();

    expect(onDisconnect).not.toHaveBeenCalled();
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(
      webSockets[1]?.send.mock.calls.map(([message]) => JSON.parse(message).event)
    ).toEqual(["receiver-finalizing", "transfer-complete"]);
  });

  it("dispatches server events and heartbeat replies", () => {
    const { socket, webSockets } = setup();
    const onRoomReady = vi.fn();
    const onPong = vi.fn();
    socket.on("room-ready", onRoomReady);
    socket.on("pong", onPong);
    socket.join({ room: "ab12", role: "sender" });
    webSockets[0]?.open();

    socket.ping();
    expect(webSockets[0]?.send).toHaveBeenCalledWith("ping");
    webSockets[0]?.onmessage?.({ data: "pong" });
    expect(onPong).toHaveBeenCalledTimes(1);

    const message = JSON.stringify({
      event: "room-ready",
      payload: { room: "ab12" },
    });
    webSockets[0]?.onmessage?.({ data: message });
    socket.off("room-ready", onRoomReady);
    webSockets[0]?.onmessage?.({ data: message });
    expect(onRoomReady).toHaveBeenCalledTimes(1);
    expect(onRoomReady).toHaveBeenCalledWith({ room: "ab12" });
  });

  it("reports a lost connection once and does not reconnect", () => {
    const { socket, webSockets } = setup();
    const onDisconnect = vi.fn();
    socket.on("disconnect", onDisconnect);
    socket.join({ room: "ab12", role: "sender" });
    webSockets[0]?.open();
    expect(socket.connected).toBe(true);

    webSockets[0]?.fail();
    vi.advanceTimersByTime(60_000);

    expect(socket.connected).toBe(false);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    expect(webSockets).toHaveLength(1);
  });

  it("stays silent and stops retrying after disconnect()", () => {
    const { socket, webSockets } = setup();
    const onDisconnect = vi.fn();
    socket.on("disconnect", onDisconnect);
    socket.join({ room: "ab12", role: "sender" });
    webSockets[0]?.fail();
    socket.disconnect();
    vi.advanceTimersByTime(60_000);

    expect(webSockets).toHaveLength(1);
    expect(onDisconnect).not.toHaveBeenCalled();
  });
});
