import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PeerStatus, TransportRole } from "../../types/transfer";
import {
  MESH_ATTEMPT_TIMEOUT_MS,
  MESH_REPLACE_DELAY_MS,
  PEER_TIMEOUT_MS,
  REJOIN_DELAY_MS,
} from "./config";
import PeerLink from "./peerLink";
import type { PeerMeshHandlers, PeerMeshLike } from "./types";

class FakeSignalingClient {
  readonly handlers = new Map<string, (payload: unknown) => void>();

  fetchRoomId = vi.fn(async () => "ab12");

  fetchIceServers = vi.fn(async () => []);

  joinRoom = vi.fn();

  rejoinRoom = vi.fn();

  emit = vi.fn();

  dispose = vi.fn();

  onStatusChange = vi.fn();

  onLatencyChange = vi.fn();

  on(event: string, handler: (payload: never) => void) {
    this.handlers.set(event, handler as (payload: unknown) => void);
  }

  trigger(event: string, payload: object) {
    this.handlers.get(event)?.(payload);
  }
}

class FakeMesh implements PeerMeshLike {
  readonly connectionCount = 2;

  status: PeerStatus = "waiting";

  channel = { readyState: "open", send: vi.fn() };

  createOffer = vi.fn(async (id: number) => ({ type: "offer" as const, sdp: `${id}` }));

  acceptOffer = vi.fn(async (id: number) => ({ type: "answer" as const, sdp: `${id}` }));

  applyAnswer = vi.fn(async () => {});

  addIceCandidate = vi.fn(async () => {});

  dispose = vi.fn();

  constructor(readonly handlers: PeerMeshHandlers) {}

  pickChannel = () => this.channel as unknown as RTCDataChannel;

  getControlChannel = this.pickChannel;

  setStatus(status: PeerStatus) {
    this.status = status;
    this.handlers.onStatusChange(status);
  }
}

async function setup(role: TransportRole) {
  const client = new FakeSignalingClient();
  const meshes: FakeMesh[] = [];
  const handlers = {
    onStateChange: vi.fn(),
    onOpen: vi.fn(),
    onMessage: vi.fn(),
    onFrame: vi.fn(),
    onChannelsLost: vi.fn(),
    onWritable: vi.fn(),
    onPeerGone: vi.fn(),
    onJoinRejected: vi.fn(),
  };
  const link = new PeerLink(role, handlers, {
    createSignalingClient: () => client,
    createPeerMesh: (_role, meshHandlers) => {
      const mesh = new FakeMesh(meshHandlers);
      meshes.push(mesh);
      return mesh;
    },
  });
  await (role === "sender" ? link.openRoom() : link.joinRoom("ab12"));

  return {
    link,
    client,
    meshes,
    handlers,
    get mesh() {
      return meshes[meshes.length - 1]!;
    },
    get state() {
      return Object.assign(
        {},
        ...handlers.onStateChange.mock.calls.map(([state]) => state)
      );
    },
    peerArrives(peerId = "peer-1") {
      client.trigger("room-ready", { room: "ab12", peerId });
    },
    peerLeaves(isLost: boolean) {
      client.trigger("peer-left", { room: "ab12", isLost });
    },
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function connect(role: TransportRole): Promise<Setup> {
  const context = await setup(role);
  context.peerArrives();
  if (role === "receiver") {
    context.client.trigger("offer", { meshId: 1, connectionId: 0, offer: {} });
  }
  context.mesh.setStatus("connected");
  await vi.advanceTimersByTimeAsync(0);
  return context;
}

describe("PeerLink", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("has the sender offer connections once a receiver arrives", async () => {
    const context = await setup("sender");
    expect(context.client.joinRoom).toHaveBeenCalledWith({
      room: "ab12",
      role: "sender",
    });
    expect(context.meshes).toHaveLength(0);

    context.peerArrives();
    await vi.advanceTimersByTimeAsync(0);
    expect(context.client.emit.mock.calls).toEqual([
      ["offer", { meshId: 1, connectionId: 0, offer: { type: "offer", sdp: "0" } }],
      ["offer", { meshId: 1, connectionId: 1, offer: { type: "offer", sdp: "1" } }],
    ]);

    context.mesh.setStatus("connected");
    context.mesh.setStatus("degraded");
    expect(context.handlers.onOpen).toHaveBeenCalledTimes(1);
    expect(context.state).toMatchObject({
      isConnected: true,
      peerStatus: "degraded",
    });
  });

  it("has the receiver answer, following the sender to new connections", async () => {
    const context = await setup("receiver");
    context.peerArrives();
    context.client.trigger("offer", { meshId: 1, connectionId: 0, offer: {} });
    context.client.trigger("offer", { meshId: 1, connectionId: 1, offer: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(context.meshes).toHaveLength(1);
    expect(context.client.emit).toHaveBeenCalledTimes(2);

    context.client.trigger("offer", { meshId: 2, connectionId: 0, offer: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(context.meshes[0]?.dispose).toHaveBeenCalled();
    expect(context.client.emit).toHaveBeenLastCalledWith("answer", {
      meshId: 2,
      connectionId: 0,
      answer: { type: "answer", sdp: "0" },
    });
  });

  it("ignores answers and candidates for connections it gave up on", async () => {
    const context = await setup("sender");
    context.peerArrives();
    await vi.advanceTimersByTimeAsync(MESH_ATTEMPT_TIMEOUT_MS);
    expect(context.meshes).toHaveLength(2);

    for (const meshId of [1, 2]) {
      context.client.trigger("answer", { meshId, connectionId: 0, answer: {} });
      context.client.trigger("ice-candidate", { meshId, connectionId: 0, candidate: {} });
    }
    expect(context.meshes[0]?.applyAnswer).not.toHaveBeenCalled();
    expect(context.meshes[0]?.addIceCandidate).not.toHaveBeenCalled();
    expect(context.meshes[1]?.applyAnswer).toHaveBeenCalledTimes(1);
    expect(context.meshes[1]?.addIceCandidate).toHaveBeenCalledTimes(1);
  });

  it.each<TransportRole>(["sender", "receiver"])(
    "does not need the server while the %s is connected directly",
    async (role) => {
      const context = await connect(role);
      context.peerLeaves(true);
      await vi.advanceTimersByTimeAsync(PEER_TIMEOUT_MS * 2);
      context.peerArrives();

      expect(context.meshes).toHaveLength(1);
      expect(context.link.isOpen).toBe(true);
      expect(context.handlers.onPeerGone).not.toHaveBeenCalled();
    }
  );

  it("replaces a direct connection that does not recover by itself", async () => {
    const context = await connect("sender");
    context.mesh.setStatus("disconnected");
    await vi.advanceTimersByTimeAsync(MESH_REPLACE_DELAY_MS - 1);
    context.mesh.setStatus("connected");
    await vi.advanceTimersByTimeAsync(PEER_TIMEOUT_MS);
    expect(context.meshes).toHaveLength(1);
    expect(context.handlers.onOpen).toHaveBeenCalledTimes(2);

    context.mesh.setStatus("disconnected");
    expect(context.state).toMatchObject({
      isConnected: false,
      peerStatus: "degraded",
    });
    await vi.advanceTimersByTimeAsync(MESH_REPLACE_DELAY_MS);
    expect(context.meshes).toHaveLength(2);
    expect(context.meshes[0]?.dispose).toHaveBeenCalled();

    context.mesh.setStatus("connected");
    expect(context.handlers.onOpen).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(PEER_TIMEOUT_MS);
    expect(context.handlers.onPeerGone).not.toHaveBeenCalled();
  });

  it("starts over when a peer that lost everything returns", async () => {
    const context = await connect("sender");
    context.mesh.setStatus("disconnected");
    context.peerLeaves(true);
    context.peerArrives();
    expect(context.meshes).toHaveLength(2);
    expect(context.handlers.onPeerGone).not.toHaveBeenCalled();
  });

  it("gives up on a peer that stays away", async () => {
    const connected = await connect("sender");
    connected.mesh.setStatus("disconnected");
    await vi.advanceTimersByTimeAsync(PEER_TIMEOUT_MS);
    expect(connected.handlers.onPeerGone.mock.calls).toEqual([["lost"]]);
    expect(connected.mesh.dispose).toHaveBeenCalled();

    const connecting = await setup("receiver");
    connecting.peerArrives();
    await vi.advanceTimersByTimeAsync(PEER_TIMEOUT_MS);
    expect(connecting.handlers.onPeerGone.mock.calls).toEqual([["unreachable"]]);
  });

  it("keeps the sender's room open for the next receiver", async () => {
    const context = await connect("sender");
    context.peerLeaves(false);
    expect(context.handlers.onPeerGone.mock.calls).toEqual([["left"]]);
    expect(context.client.dispose).not.toHaveBeenCalled();
    expect(context.state).toMatchObject({
      isConnected: false,
      peerStatus: "waiting",
    });
    await vi.advanceTimersByTimeAsync(PEER_TIMEOUT_MS);
    expect(context.meshes).toHaveLength(1);

    context.peerArrives("peer-2");
    context.mesh.setStatus("connected");
    expect(context.link.isOpen).toBe(true);
  });

  it("does not confuse a new receiver with the previous one", async () => {
    const context = await connect("sender");
    context.peerLeaves(true);
    context.peerArrives("peer-2");
    expect(context.handlers.onPeerGone.mock.calls).toEqual([["lost"]]);
    expect(context.meshes).toHaveLength(2);
  });

  it("has the receiver leave the room when the sender does", async () => {
    const context = await connect("receiver");
    context.peerLeaves(false);
    expect(context.handlers.onPeerGone.mock.calls).toEqual([["left"]]);
    expect(context.client.dispose).toHaveBeenCalled();
    expect(context.state).toMatchObject({
      signalingStatus: "disconnected",
      peerStatus: "disconnected",
    });
  });

  it("only accepts being turned away the first time", async () => {
    const rejection = { room: "ab12", reason: "sender-not-found" };
    const context = await setup("receiver");
    context.client.trigger("join-rejected", rejection);
    expect(context.handlers.onJoinRejected).toHaveBeenCalledWith("sender-not-found");
    expect(context.client.dispose).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(PEER_TIMEOUT_MS);
    expect(context.handlers.onPeerGone).not.toHaveBeenCalled();

    // Both lost the server, and the receiver is the first to return.
    const returning = await connect("receiver");
    returning.client.trigger("join-rejected", rejection);
    expect(returning.client.rejoinRoom).toHaveBeenCalledWith(REJOIN_DELAY_MS);
    expect(returning.handlers.onJoinRejected).not.toHaveBeenCalled();
  });

  it("does nothing more once disposed", async () => {
    const context = await connect("sender");
    context.mesh.setStatus("disconnected");
    context.handlers.onStateChange.mockClear();
    context.link.dispose();
    await vi.advanceTimersByTimeAsync(PEER_TIMEOUT_MS);

    expect(context.meshes).toHaveLength(1);
    expect(context.client.dispose).toHaveBeenCalled();
    expect(context.handlers.onPeerGone).not.toHaveBeenCalled();
    expect(context.handlers.onStateChange).not.toHaveBeenCalled();

    const leavingEarly = new FakeSignalingClient();
    const link = new PeerLink("receiver", context.handlers, {
      createSignalingClient: () => leavingEarly,
    });
    const joining = link.joinRoom("ab12");
    link.dispose();
    await joining;
    expect(leavingEarly.joinRoom).not.toHaveBeenCalled();
  });
});
