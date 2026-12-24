import { describe, expect, it, vi } from "vitest";
import PeerMesh from "./peerMesh";

const HIGH_WATER_MARK = 1024;

class FakeChannel {
  readyState = "connecting";

  bufferedAmount = 0;

  onopen: (() => void) | null = null;

  onclose: (() => void) | null = null;

  onmessage: ((event: { data: unknown }) => void) | null = null;

  onbufferedamountlow: (() => void) | null = null;

  open() {
    this.readyState = "open";
    this.onopen?.();
  }

  close() {
    this.readyState = "closed";
    this.onclose?.();
  }
}

class FakePeerConnection {
  iceConnectionState = "new";

  channels: FakeChannel[] = [];

  oniceconnectionstatechange: (() => void) | null = null;

  close = vi.fn();

  createDataChannel() {
    const channel = new FakeChannel();
    this.channels.push(channel);
    return channel;
  }

  setState(state: string) {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }

  connect() {
    this.setState("connected");
    this.channels.forEach((channel) => channel.open());
  }
}

function setup({ connections = 2, channels = 2 } = {}) {
  const peerConnections: FakePeerConnection[] = [];
  const handlers = {
    onIceCandidate: vi.fn(),
    onStatusChange: vi.fn(),
    onData: vi.fn(),
    onChannelsLost: vi.fn(),
    onWritable: vi.fn(),
  };
  const mesh = new PeerMesh(
    {
      role: "sender",
      peerConnectionCount: connections,
      dataChannelsPerConnection: channels,
      dataChannelHighWaterMark: HIGH_WATER_MARK,
      dataChannelLowWaterMark: HIGH_WATER_MARK / 2,
    },
    handlers,
    {},
    () => {
      const peerConnection = new FakePeerConnection();
      peerConnections.push(peerConnection);
      return peerConnection as unknown as RTCPeerConnection;
    }
  );

  return { mesh, handlers, peerConnections };
}

describe("PeerMesh", () => {
  it("reports how much of it works", () => {
    const { handlers, peerConnections } = setup();
    const [first, second] = peerConnections;

    first?.setState("connected");
    expect(handlers.onStatusChange).not.toHaveBeenCalled();

    first?.connect();
    second?.connect();
    second?.setState("disconnected");
    second?.setState("connected");
    second?.setState("failed");
    first?.channels.forEach((channel) => channel.close());

    expect(handlers.onStatusChange.mock.calls.flat()).toEqual([
      "connected",
      "degraded",
      "connected",
      "degraded",
      "disconnected",
    ]);
  });

  it("takes turns between all channels that have room", () => {
    const { mesh, peerConnections } = setup();
    expect(mesh.pickChannel()).toBeNull();

    peerConnections.forEach((peerConnection) => peerConnection.connect());
    const channels = peerConnections.flatMap((connection) => connection.channels);
    const picked = Array.from({ length: 4 }, () => mesh.pickChannel());
    expect(new Set(picked)).toEqual(new Set(channels));

    channels.forEach((channel) => {
      channel.bufferedAmount = HIGH_WATER_MARK + 1;
    });
    expect(mesh.pickChannel()).toBeNull();

    channels[2]!.bufferedAmount = 0;
    expect(mesh.pickChannel()).toBe(channels[2]);
  });

  it("stops using a broken connection and names its channels", () => {
    const { mesh, handlers, peerConnections } = setup();
    const [first, second] = peerConnections;
    peerConnections.forEach((peerConnection) => peerConnection.connect());

    first?.setState("disconnected");
    expect(handlers.onChannelsLost).toHaveBeenLastCalledWith(first?.channels);
    expect(second?.channels).toContain(mesh.pickChannel());
    expect(second?.channels).toContain(mesh.pickChannel());
    expect(second?.channels).toContain(mesh.getControlChannel());
    expect(first?.close).not.toHaveBeenCalled();

    first?.setState("failed");
    expect(first?.close).toHaveBeenCalled();

    second?.channels[0]?.close();
    expect(handlers.onChannelsLost).toHaveBeenLastCalledWith([
      second?.channels[0],
    ]);
    expect(mesh.pickChannel()).toBe(second?.channels[1]);
  });

  it("says when there may be room again", () => {
    const { handlers, peerConnections } = setup({ connections: 1, channels: 1 });
    peerConnections[0]?.connect();
    handlers.onWritable.mockClear();

    peerConnections[0]?.channels[0]?.onbufferedamountlow?.();
    expect(handlers.onWritable).toHaveBeenCalledTimes(1);
  });

  it("gives up all channels at once and goes silent when disposed", () => {
    const { mesh, handlers, peerConnections } = setup();
    peerConnections.forEach((peerConnection) => peerConnection.connect());
    handlers.onStatusChange.mockClear();

    mesh.dispose();
    mesh.dispose();

    expect(handlers.onChannelsLost).toHaveBeenCalledTimes(1);
    expect(handlers.onChannelsLost.mock.calls[0]?.[0]).toHaveLength(4);
    peerConnections.forEach((peerConnection) => {
      expect(peerConnection.close).toHaveBeenCalledTimes(1);
      peerConnection.channels.forEach((channel) => channel.close());
    });
    expect(handlers.onStatusChange).not.toHaveBeenCalled();
    expect(handlers.onChannelsLost).toHaveBeenCalledTimes(1);
  });
});
