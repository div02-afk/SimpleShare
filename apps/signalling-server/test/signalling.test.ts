import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { STALE_AFTER_MS } from "../src/room";

const { SIGNALING_ROOM } = env as unknown as Env;
const worker = (exports as unknown as { default: Fetcher }).default;

const openSockets: WebSocket[] = [];
let nextRoom = 0;

/** Rooms outlive a test, so give each one its own code. */
function createRoom(): string {
  nextRoom += 1;
  return nextRoom.toString().padStart(4, "0");
}

function get(path: string, init?: RequestInit): Promise<Response> {
  return worker.fetch(`https://signalling.test${path}`, init as never);
}

async function join(room: string, role: string, peerId = crypto.randomUUID()) {
  const response = await get(`/rooms/${room}?role=${role}&peer=${peerId}`, {
    headers: { Upgrade: "websocket" },
  });
  const socket = response.webSocket;
  if (!socket) {
    throw new Error(`Expected a WebSocket, got ${response.status}`);
  }

  const received: unknown[] = [];
  socket.addEventListener("message", ({ data }) => {
    received.push(data === "pong" ? data : JSON.parse(data as string));
  });
  socket.accept();
  openSockets.push(socket);

  return {
    peerId,
    socket,
    received,
    emit(event: string, payload: unknown) {
      socket.send(JSON.stringify({ event, payload }));
    },
    async waitFor(count: number) {
      await vi.waitFor(() => expect(received).toHaveLength(count));
      return received;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const socket of openSockets.splice(0)) {
    try {
      socket.close();
    } catch {
      // Already closed by the test.
    }
  }
});

describe("rooms", () => {
  it("announces room-ready to both peers once both have joined", async () => {
    const room = createRoom();
    const sender = await join(room, "sender");
    expect(sender.received).toEqual([]);

    const receiver = await join(room, "receiver");
    expect(await sender.waitFor(1)).toEqual([
      { event: "room-ready", payload: { room, peerId: receiver.peerId } },
    ]);
    expect(await receiver.waitFor(1)).toEqual([
      { event: "room-ready", payload: { room, peerId: sender.peerId } },
    ]);
  });

  it("lets a client take over from its own dead connection", async () => {
    const room = createRoom();
    const sender = await join(room, "sender");
    const receiver = await join(room, "receiver");
    await sender.waitFor(1);
    await receiver.waitFor(1);

    const returning = await join(room, "sender", sender.peerId);
    await returning.waitFor(1);

    // The receiver is told who is there, not that anyone left.
    expect((await receiver.waitFor(2))[1]).toEqual({
      event: "room-ready",
      payload: { room, peerId: sender.peerId },
    });
    returning.emit("offer", { connectionId: 0 });
    expect((await receiver.waitFor(3))[2]).toMatchObject({ event: "offer" });
  });

  it("says whether a peer closed its connection or lost it", async () => {
    const room = createRoom();
    const sender = await join(room, "sender");
    const receiver = await join(room, "receiver");
    await sender.waitFor(1);

    receiver.socket.close(4000, "Reconnecting");
    expect((await sender.waitFor(2))[1]).toEqual({
      event: "peer-left",
      payload: { room, role: "receiver", isLost: true },
    });
  });

  it("still admits clients that do not identify themselves", async () => {
    const room = createRoom();
    const response = await get(`/rooms/${room}?role=sender`, {
      headers: { Upgrade: "websocket" },
    });

    expect(response.status).toBe(101);
    response.webSocket?.accept();
    response.webSocket?.close();
  });

  it("rejects a receiver when there is no sender", async () => {
    const room = createRoom();
    const receiver = await join(room, "receiver");

    expect(await receiver.waitFor(1)).toEqual([
      { event: "join-rejected", payload: { room, reason: "sender-not-found" } },
    ]);
  });

  it("rejects a role that is already taken, without disturbing the room", async () => {
    const room = createRoom();
    const sender = await join(room, "sender");
    const receiver = await join(room, "receiver");
    await sender.waitFor(1);

    const intruder = await join(room, "receiver");
    expect(await intruder.waitFor(1)).toEqual([
      { event: "join-rejected", payload: { room, reason: "duplicate-role" } },
    ]);

    intruder.emit("receiver-error", { room, error: "spoofed" });
    intruder.socket.close();
    receiver.emit("receiver-finalizing", { room });
    expect((await sender.waitFor(2))[1]).toEqual({
      event: "receiver-finalizing",
      payload: { room },
    });
  });

  it("relays events to the other peer only, in order", async () => {
    const room = createRoom();
    const sender = await join(room, "sender");
    const receiver = await join(room, "receiver");
    await sender.waitFor(1);
    await receiver.waitFor(1);

    for (let connectionId = 0; connectionId < 12; connectionId += 1) {
      sender.emit("offer", { room, connectionId, offer: { type: "offer" } });
    }

    const offers = (await receiver.waitFor(13)).slice(1) as Array<{
      payload: { connectionId: number };
    }>;
    expect(offers.map(({ payload }) => payload.connectionId)).toEqual(
      Array.from({ length: 12 }, (_, index) => index)
    );
    expect(sender.received).toHaveLength(1);
  });

  it("does not relay server events or malformed messages", async () => {
    const room = createRoom();
    const sender = await join(room, "sender");
    const receiver = await join(room, "receiver");
    await receiver.waitFor(1);

    sender.emit("peer-left", { room, role: "sender" });
    sender.socket.send("not json");
    sender.socket.send("null");
    sender.emit("metadata", { room, name: "file.txt" });

    expect((await receiver.waitFor(2))[1]).toMatchObject({ event: "metadata" });
  });

  it("announces peer-left and lets a new receiver take the slot", async () => {
    const room = createRoom();
    const sender = await join(room, "sender");
    const receiver = await join(room, "receiver");
    await sender.waitFor(1);

    receiver.socket.close();
    expect((await sender.waitFor(2))[1]).toEqual({
      event: "peer-left",
      payload: { room, role: "receiver", isLost: false },
    });

    await join(room, "receiver");
    expect((await sender.waitFor(3))[2]).toMatchObject({ event: "room-ready" });
  });

  it("keeps the room working after hibernation", async () => {
    const room = createRoom();
    const sender = await join(room, "sender");
    await evictDurableObject(SIGNALING_ROOM.getByName(room));

    const receiver = await join(room, "receiver");
    await sender.waitFor(1);
    await receiver.waitFor(1);
    await evictDurableObject(SIGNALING_ROOM.getByName(room));

    sender.emit("metadata", { room, name: "file.txt" });
    expect((await receiver.waitFor(2))[1]).toMatchObject({ event: "metadata" });

    await evictDurableObject(SIGNALING_ROOM.getByName(room));
    receiver.socket.close();
    expect((await sender.waitFor(2))[1]).toEqual({
      event: "peer-left",
      payload: { room, role: "receiver", isLost: false },
    });
  });

  it("answers heartbeats", async () => {
    const sender = await join(createRoom(), "sender");
    sender.socket.send("ping");
    expect(await sender.waitFor(1)).toEqual(["pong"]);
  });

  it("frees the slot of a peer that stopped sending heartbeats", async () => {
    const room = createRoom();
    const sender = await join(room, "sender");
    await join(room, "receiver");
    await sender.waitFor(1);

    // The sender stays alive through its heartbeats; the receiver sends none.
    const now = Date.now();
    await runInDurableObject(SIGNALING_ROOM.getByName(room), (_, state) => {
      vi.spyOn(Date, "now").mockReturnValue(now + STALE_AFTER_MS + 1000);
      vi.spyOn(state, "getWebSocketAutoResponseTimestamp").mockImplementation(
        (socket) =>
          (socket.deserializeAttachment() as { role: string }).role === "sender"
            ? new Date(now + STALE_AFTER_MS)
            : null
      );
    });

    const replacement = await join(room, "receiver");
    expect((await sender.waitFor(3)).slice(1)).toEqual([
      { event: "peer-left", payload: { room, role: "receiver", isLost: true } },
      { event: "room-ready", payload: { room, peerId: replacement.peerId } },
    ]);
    expect(await replacement.waitFor(1)).toMatchObject([
      { event: "room-ready" },
    ]);
  });

  it("refuses requests that cannot join a room", async () => {
    const upgrade = { headers: { Upgrade: "websocket" } };

    expect((await get("/rooms/abcd?role=sender")).status).toBe(426);
    expect((await get("/rooms/abcd?role=admin", upgrade)).status).toBe(400);
    expect((await get("/rooms/toolong?role=sender", upgrade)).status).toBe(404);
    expect(
      (await get("/rooms/abcd?role=sender&peer=short", upgrade)).status
    ).toBe(400);
  });
});

describe("HTTP routes", () => {
  it("GET /random returns a 4-character room code", async () => {
    const response = await get("/random");

    expect(await response.text()).toMatch(/^[0-9a-f]{4}$/);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("GET /ice-servers returns the raw ICE server array", async () => {
    const iceServers = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        Response.json({ iceServers }, { status: 201 })
      );

    const response = await get("/ice-servers");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(iceServers);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(fetchSpy.mock.calls[0]?.[0]).toContain("/turn/keys/test-key-id/");
  });

  it("GET /ice-servers returns 500 when Cloudflare rejects the request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(null, { status: 401 })
    );

    const response = await get("/ice-servers");

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Failed to fetch ICE servers",
    });
  });

  it("GET /healthz reports ok", async () => {
    const response = await get("/healthz");

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ok" });
  });

  it("returns 404 for unknown routes", async () => {
    expect((await get("/turn")).status).toBe(404);
  });
});
