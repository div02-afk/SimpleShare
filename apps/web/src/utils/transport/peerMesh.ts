import type { PeerStatus } from "../../types/transfer";
import type { PeerMeshConfig, PeerMeshHandlers, PeerMeshLike } from "./types";

interface MeshConnection {
  peerConnection: RTCPeerConnection;
  channels: RTCDataChannel[];
  nextChannelIndex: number;
  /** It had an open channel, so having none now means it broke. */
  hasOpened: boolean;
  /** It cannot recover. */
  hasFailed: boolean;
}

/**
 * One attempt at connecting two peers through several parallel connections.
 * It keeps working while at least one of them does. A mesh that stops working
 * is not repaired but replaced by a new one, see PeerLink.
 */
export class PeerMesh implements PeerMeshLike {
  readonly connectionCount: number;

  private readonly connections: MeshConnection[];

  private nextConnectionIndex = 0;

  private hasEverConnected = false;

  private currentStatus: PeerStatus = "waiting";

  private isDisposed = false;

  constructor(
    private readonly config: PeerMeshConfig,
    private readonly handlers: PeerMeshHandlers,
    rtcConfiguration: RTCConfiguration,
    createPeerConnection = (configuration: RTCConfiguration) =>
      new RTCPeerConnection(configuration)
  ) {
    this.connectionCount = config.peerConnectionCount;
    this.connections = Array.from({ length: this.connectionCount }, () => ({
      peerConnection: createPeerConnection(rtcConfiguration),
      channels: [],
      nextChannelIndex: 0,
      hasOpened: false,
      hasFailed: false,
    }));
    this.connections.forEach((connection, connectionId) => {
      this.attachConnection(connection, connectionId);
    });
  }

  get status(): PeerStatus {
    return this.currentStatus;
  }

  async createOffer(connectionId: number): Promise<RTCSessionDescriptionInit> {
    const peerConnection = this.requirePeerConnection(connectionId);
    const offer = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offer);
    return offer;
  }

  async acceptOffer(
    connectionId: number,
    offer: RTCSessionDescriptionInit
  ): Promise<RTCSessionDescriptionInit> {
    const peerConnection = this.requirePeerConnection(connectionId);
    await peerConnection.setRemoteDescription(offer);
    const answer = await peerConnection.createAnswer();
    await peerConnection.setLocalDescription(answer);
    return answer;
  }

  async applyAnswer(
    connectionId: number,
    answer: RTCSessionDescriptionInit
  ): Promise<void> {
    await this.requirePeerConnection(connectionId).setRemoteDescription(answer);
  }

  async addIceCandidate(
    connectionId: number,
    candidate: RTCIceCandidateInit
  ): Promise<void> {
    await this.requirePeerConnection(connectionId).addIceCandidate(candidate);
  }

  pickChannel(): RTCDataChannel | null {
    for (let offset = 0; offset < this.connectionCount; offset += 1) {
      const connectionId =
        (this.nextConnectionIndex + offset) % this.connectionCount;
      const connection = this.connections[connectionId]!;
      if (!isUsable(connection)) {
        continue;
      }

      const { channels } = connection;
      for (let index = 0; index < channels.length; index += 1) {
        const channelIndex =
          (connection.nextChannelIndex + index) % channels.length;
        const channel = channels[channelIndex]!;
        if (
          channel.readyState === "open" &&
          channel.bufferedAmount <= this.config.dataChannelHighWaterMark
        ) {
          connection.nextChannelIndex = (channelIndex + 1) % channels.length;
          this.nextConnectionIndex = (connectionId + 1) % this.connectionCount;
          return channel;
        }
      }
    }

    return null;
  }

  getControlChannel(): RTCDataChannel | null {
    return (
      this.connections
        .find(isUsable)
        ?.channels.find((channel) => channel.readyState === "open") ?? null
    );
  }

  dispose(): void {
    if (this.isDisposed) {
      return;
    }

    this.isDisposed = true;
    for (const { peerConnection, channels } of this.connections) {
      peerConnection.onicecandidate = null;
      peerConnection.oniceconnectionstatechange = null;
      peerConnection.ondatachannel = null;
      for (const channel of channels) {
        channel.onopen = null;
        channel.onclose = null;
        channel.onmessage = null;
        channel.onbufferedamountlow = null;
      }
      // Closes the channels too, which is how the peer finds out.
      peerConnection.close();
    }
    this.handlers.onChannelsLost(
      this.connections.flatMap(({ channels }) => channels)
    );
  }

  private attachConnection(
    connection: MeshConnection,
    connectionId: number
  ): void {
    const { peerConnection } = connection;

    peerConnection.onicecandidate = ({ candidate }) => {
      if (candidate) {
        this.handlers.onIceCandidate(candidate.toJSON(), connectionId);
      }
    };

    peerConnection.oniceconnectionstatechange = () => {
      const state = peerConnection.iceConnectionState;
      if (state === "failed") {
        // Closing it lets the peer know in case it still has hope.
        connection.hasFailed = true;
        peerConnection.close();
      }
      if (state === "failed" || state === "disconnected") {
        this.handlers.onChannelsLost(connection.channels);
      }
      this.updateStatus();
    };

    if (this.config.role === "receiver") {
      peerConnection.ondatachannel = ({ channel }) => {
        this.attachChannel(connection, channel);
      };
      return;
    }

    for (let index = 0; index < this.config.dataChannelsPerConnection; index += 1) {
      this.attachChannel(
        connection,
        peerConnection.createDataChannel(`data-${connectionId}-${index}`)
      );
    }
  }

  private attachChannel(
    connection: MeshConnection,
    channel: RTCDataChannel
  ): void {
    connection.channels.push(channel);
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = this.config.dataChannelLowWaterMark;

    const handleOpen = () => {
      connection.hasOpened = true;
      this.updateStatus();
    };

    channel.onopen = handleOpen;
    channel.onclose = () => {
      this.handlers.onChannelsLost([channel]);
      this.updateStatus();
    };
    channel.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      this.handlers.onData(data, channel);
    };
    channel.onbufferedamountlow = () => {
      this.handlers.onWritable();
    };

    if (channel.readyState === "open") {
      handleOpen();
    }
  }

  private updateStatus(): void {
    if (this.isDisposed) {
      return;
    }

    const nextStatus = this.getStatus();
    if (nextStatus === "connected" || nextStatus === "degraded") {
      this.hasEverConnected = true;
    }

    if (nextStatus !== this.currentStatus) {
      this.currentStatus = nextStatus;
      this.handlers.onStatusChange(nextStatus);
    }

    // A connection may have become usable without changing the overall status.
    this.handlers.onWritable();
  }

  private getStatus(): PeerStatus {
    if (!this.connections.some(isUsable)) {
      return this.hasEverConnected ? "disconnected" : "waiting";
    }

    return this.connections.some(isBroken) ? "degraded" : "connected";
  }

  private requirePeerConnection(connectionId: number): RTCPeerConnection {
    const connection = this.connections[connectionId];
    if (!connection) {
      throw new Error(`Unknown peer connection ${connectionId}.`);
    }

    return connection.peerConnection;
  }
}

function hasOpenChannel({ channels }: MeshConnection): boolean {
  return channels.some((channel) => channel.readyState === "open");
}

function isUsable(connection: MeshConnection): boolean {
  const { iceConnectionState } = connection.peerConnection;
  return (
    !connection.hasFailed &&
    (iceConnectionState === "connected" || iceConnectionState === "completed") &&
    hasOpenChannel(connection)
  );
}

function isBroken(connection: MeshConnection): boolean {
  return (
    connection.hasFailed ||
    connection.peerConnection.iceConnectionState === "disconnected" ||
    (connection.hasOpened && !hasOpenChannel(connection))
  );
}

export default PeerMesh;
