import type { ConnectionStage, TransportRole } from "../../types/transfer";
import {
  DATA_CHANNEL_HIGH_WATER_MARK,
  DATA_CHANNEL_LOW_WATER_MARK,
  DEFAULT_DATA_CHANNELS_PER_CONNECTION,
  DEFAULT_PEER_CONNECTION_COUNT,
  MESH_ATTEMPT_TIMEOUT_MS,
  MESH_REPLACE_DELAY_MS,
  PEER_TIMEOUT_MS,
  REJOIN_DELAY_MS,
} from "./config";
import { decodeFrame, decodeMessage, encodeMessage } from "./frameProtocol";
import PeerMesh from "./peerMesh";
import SignalingClient from "./signalingClient";
import type {
  JoinRejectedPayload,
  OfferPayload,
  PeerGoneReason,
  PeerLeftPayload,
  PeerLinkHandlers,
  PeerLinkLike,
  PeerMeshHandlers,
  PeerMeshLike,
  RoomReadyPayload,
  SignalingClientLike,
  TransferMessage,
} from "./types";

export type CreatePeerMesh = (
  role: TransportRole,
  handlers: PeerMeshHandlers,
  rtcConfiguration: RTCConfiguration
) => PeerMeshLike;

interface PeerLinkDependencies {
  createSignalingClient?: () => SignalingClientLike;
  createPeerMesh?: CreatePeerMesh;
}

const createDefaultPeerMesh: CreatePeerMesh = (
  role,
  handlers,
  rtcConfiguration
) =>
  new PeerMesh(
    {
      role,
      peerConnectionCount: DEFAULT_PEER_CONNECTION_COUNT,
      dataChannelsPerConnection: DEFAULT_DATA_CHANNELS_PER_CONNECTION,
      dataChannelHighWaterMark: DATA_CHANNEL_HIGH_WATER_MARK,
      dataChannelLowWaterMark: DATA_CHANNEL_LOW_WATER_MARK,
    },
    handlers,
    rtcConfiguration
  );

/**
 * The connection to the other peer, from entering the room until either side
 * leaves.
 *
 * The signaling server introduces the peers, after which they no longer depend
 * on it: each side reconnects to it on its own, and what the peers have going
 * between them carries on. If the direct connection breaks, the sender starts
 * a new one through the server. Only a peer that leaves, or that cannot be
 * reached for a while, is reported as gone.
 */
export class PeerLink implements PeerLinkLike {
  private readonly signalingClient: SignalingClientLike;

  private readonly createPeerMesh: CreatePeerMesh;

  private iceServers: RTCIceServer[] = [];

  /** The peer in the room, or null while there is none. */
  private peerId: string | null = null;

  private mesh: PeerMeshLike | null = null;

  private meshId = 0;

  private wasOpen = false;

  private hasBeenOpen = false;

  private connectionStage: ConnectionStage = "idle";

  /** Runs until the mesh opens. The sender then replaces it. */
  private meshTimeout: ReturnType<typeof setTimeout> | null = null;

  /** Runs while the peer cannot be reached. */
  private peerTimeout: ReturnType<typeof setTimeout> | null = null;

  private isDisposed = false;

  constructor(
    private readonly role: TransportRole,
    private readonly handlers: PeerLinkHandlers,
    dependencies: PeerLinkDependencies = {}
  ) {
    this.createPeerMesh = dependencies.createPeerMesh ?? createDefaultPeerMesh;
    this.signalingClient =
      dependencies.createSignalingClient?.() ?? new SignalingClient();
    this.bindSignalingEvents();
  }

  get isOpen(): boolean {
    return (
      this.mesh?.status === "connected" || this.mesh?.status === "degraded"
    );
  }

  async openRoom(): Promise<string> {
    const [room, iceServers] = await Promise.all([
      this.signalingClient.fetchRoomId(),
      this.signalingClient.fetchIceServers(),
    ]);
    this.enterRoom(room, iceServers);
    return room;
  }

  async joinRoom(room: string): Promise<void> {
    let iceServers: RTCIceServer[];
    try {
      iceServers = await this.signalingClient.fetchIceServers();
    } catch (error) {
      if (!this.isDisposed) {
        this.leaveRoom();
      }
      throw error;
    }

    this.enterRoom(room, iceServers);
    if (!this.isDisposed) {
      this.startPeerTimeout();
    }
  }

  pickChannel(maxConnections: number): RTCDataChannel | null {
    return this.mesh?.pickChannel(maxConnections) ?? null;
  }

  send(message: TransferMessage): void {
    this.mesh?.getControlChannel()?.send(encodeMessage(message));
  }

  dispose(): void {
    if (this.isDisposed) {
      return;
    }

    this.isDisposed = true;
    this.closeMesh();
    this.clearPeerTimeout();
    this.signalingClient.dispose();
  }

  private enterRoom(room: string, iceServers: RTCIceServer[]): void {
    if (this.isDisposed) {
      return;
    }

    this.iceServers = iceServers;
    this.signalingClient.joinRoom({ room, role: this.role });
    this.setConnectionStage("waiting-for-peer");
  }

  private bindSignalingEvents(): void {
    const client = this.signalingClient;

    client.onStatusChange((signalingStatus) => {
      if (!this.isDisposed) {
        this.handlers.onStateChange({ signalingStatus });
      }
    });
    client.onLatencyChange((signalingLatencyMs) => {
      if (!this.isDisposed) {
        this.handlers.onStateChange({ signalingLatencyMs });
      }
    });
    client.on("room-ready", (payload) => {
      this.handleRoomReady(payload);
    });
    client.on("join-rejected", (payload) => {
      this.handleJoinRejected(payload);
    });
    client.on("peer-left", (payload) => {
      this.handlePeerLeft(payload);
    });
    client.on("offer", (payload) => {
      void this.handleOffer(payload);
    });
    client.on("answer", ({ meshId, connectionId, answer }) => {
      if (meshId === this.meshId) {
        this.mesh?.applyAnswer(connectionId, answer).catch(reportFailure);
      }
    });
    client.on("ice-candidate", ({ meshId, connectionId, candidate }) => {
      if (meshId === this.meshId) {
        this.mesh?.addIceCandidate(connectionId, candidate).catch(reportFailure);
      }
    });
  }

  /** Both peers are in the room, for the first time or after reconnecting. */
  private handleRoomReady({ peerId }: RoomReadyPayload): void {
    if (this.peerId !== null && this.peerId !== peerId) {
      this.losePeer("lost");
      if (this.isDisposed) {
        return;
      }
    }

    this.peerId = peerId;
    if (this.isOpen) {
      return;
    }

    this.startPeerTimeout();
    if (this.role === "sender") {
      this.startMesh();
    }
  }

  private handleJoinRejected({ reason }: JoinRejectedPayload): void {
    if (this.peerId !== null) {
      // This client was let in before. The peer must have lost its connection
      // to the server too, and has yet to return.
      this.signalingClient.rejoinRoom(REJOIN_DELAY_MS);
      return;
    }

    this.leaveRoom();
    this.handlers.onJoinRejected(reason);
  }

  private handlePeerLeft({ isLost }: PeerLeftPayload): void {
    // A peer that only lost the server can still be connected directly.
    if (!isLost) {
      this.losePeer("left");
    }
  }

  private async handleOffer({
    meshId,
    connectionId,
    offer,
  }: OfferPayload): Promise<void> {
    if (this.mesh === null || this.meshId !== meshId) {
      this.replaceMesh(meshId);
    }

    const { mesh } = this;
    try {
      const answer = await mesh?.acceptOffer(connectionId, offer);
      if (answer && this.mesh === mesh) {
        this.signalingClient.emit("answer", { meshId, connectionId, answer });
      }
    } catch (error) {
      reportFailure(error);
    }
  }

  /** Has the sender offer the receiver a new set of connections. */
  private startMesh(): void {
    this.replaceMesh(this.meshId + 1);
    this.startMeshTimeout(MESH_ATTEMPT_TIMEOUT_MS);

    const { mesh, meshId } = this;
    if (mesh) {
      void this.sendOffers(mesh, meshId);
    }
  }

  private async sendOffers(mesh: PeerMeshLike, meshId: number): Promise<void> {
    try {
      for (
        let connectionId = 0;
        connectionId < mesh.connectionCount;
        connectionId += 1
      ) {
        const offer = await mesh.createOffer(connectionId);
        if (this.mesh !== mesh) {
          return;
        }

        this.signalingClient.emit("offer", { meshId, connectionId, offer });
      }
    } catch (error) {
      reportFailure(error);
    }
  }

  private replaceMesh(meshId: number): void {
    this.closeMesh();
    this.meshId = meshId;

    try {
      this.mesh = this.createPeerMesh(
        this.role,
        {
          onIceCandidate: (candidate, connectionId) => {
            this.setConnectionStage("checking-ice");
            this.signalingClient.emit("ice-candidate", {
              meshId,
              connectionId,
              candidate,
            });
          },
          onStatusChange: () => {
            this.handleMeshStatusChange();
          },
          onData: (data, channel) => {
            this.handleData(data, channel);
          },
          onChannelsLost: (channels) => {
            if (!this.isDisposed) {
              this.handlers.onChannelsLost(channels);
            }
          },
          onWritable: () => {
            this.handlers.onWritable();
          },
        },
        { iceServers: this.iceServers }
      );
    } catch (error) {
      // Without WebRTC there is no way to reach the peer, so let it time out.
      reportFailure(error);
    }

    this.setConnectionStage("starting-webrtc");
  }

  private closeMesh(): void {
    this.clearMeshTimeout();
    const { mesh } = this;
    this.mesh = null;
    this.wasOpen = false;
    mesh?.dispose();
  }

  private handleMeshStatusChange(): void {
    const { isOpen, wasOpen } = this;
    this.wasOpen = isOpen;

    if (isOpen && !wasOpen) {
      this.hasBeenOpen = true;
      this.clearMeshTimeout();
      this.clearPeerTimeout();
    } else if (!isOpen && wasOpen) {
      this.startPeerTimeout();
      if (this.role === "sender") {
        this.startMeshTimeout(MESH_REPLACE_DELAY_MS);
      }
    }

    this.reportState();
    if (isOpen && !wasOpen) {
      this.handlers.onOpen();
    }
  }

  private handleData(
    data: string | ArrayBuffer,
    channel: RTCDataChannel
  ): void {
    if (typeof data === "string") {
      const message = decodeMessage(data);
      if (message) {
        this.handlers.onMessage(message);
      }
      return;
    }

    const frame = decodeFrame(data);
    if (frame) {
      this.handlers.onFrame(frame, (message) => {
        if (channel.readyState === "open") {
          channel.send(encodeMessage(message));
        }
      });
    }
  }

  private losePeer(reason: PeerGoneReason): void {
    if (this.peerId === null && this.role === "sender") {
      return;
    }

    this.peerId = null;
    this.closeMesh();
    this.clearPeerTimeout();
    this.hasBeenOpen = false;

    if (this.role === "sender") {
      // The room is still there, so another receiver can use the code.
      this.setConnectionStage("waiting-for-peer");
    } else {
      this.leaveRoom();
    }
    this.handlers.onPeerGone(reason);
  }

  private leaveRoom(): void {
    this.dispose();
    this.handlers.onStateChange({
      isConnected: false,
      signalingStatus: "disconnected",
      signalingLatencyMs: null,
      peerStatus: "disconnected",
      connectionStage: "idle",
    });
  }

  private setConnectionStage(connectionStage: ConnectionStage): void {
    this.connectionStage = connectionStage;
    this.reportState();
  }

  private reportState(): void {
    if (this.isDisposed) {
      return;
    }

    let peerStatus = this.mesh?.status ?? "waiting";
    if (!this.isOpen) {
      peerStatus = this.hasBeenOpen ? "degraded" : "waiting";
    }

    this.handlers.onStateChange({
      isConnected: this.isOpen,
      peerStatus,
      connectionStage: this.connectionStage,
    });
  }

  private startMeshTimeout(delayMs: number): void {
    this.clearMeshTimeout();
    this.meshTimeout = setTimeout(() => {
      this.startMesh();
    }, delayMs);
  }

  private clearMeshTimeout(): void {
    if (this.meshTimeout !== null) {
      clearTimeout(this.meshTimeout);
      this.meshTimeout = null;
    }
  }

  private startPeerTimeout(): void {
    this.clearPeerTimeout();
    this.peerTimeout = setTimeout(() => {
      this.losePeer(this.hasBeenOpen ? "lost" : "unreachable");
    }, PEER_TIMEOUT_MS);
  }

  private clearPeerTimeout(): void {
    if (this.peerTimeout !== null) {
      clearTimeout(this.peerTimeout);
      this.peerTimeout = null;
    }
  }
}

/** Failed negotiations need no handling: the sender starts over in time. */
function reportFailure(error: unknown): void {
  if (import.meta.env.DEV) {
    console.debug("[webrtc] negotiation failed", error);
  }
}

export default PeerLink;
