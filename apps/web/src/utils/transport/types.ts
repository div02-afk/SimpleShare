import type {
  CompressionMode,
  PeerStatus,
  SignalingStatus,
  TransferMetadata,
  TransferState,
  TransportRole,
  WriteMode,
} from "../../types/transfer";

export type ChunkEncoding = "raw" | "deflate";
export type JoinRejectedReason =
  | "sender-not-found"
  | "duplicate-role"
  | "room-full";

// Signaling: how two browsers find each other. Nothing about the files being
// transferred goes through the server.

export interface JoinRoomPayload {
  room: string;
  role: TransportRole;
}

export interface RoomReadyPayload {
  room: string;
  peerId: string;
}

export interface JoinRejectedPayload {
  room: string;
  reason: JoinRejectedReason;
}

export interface PeerLeftPayload {
  room: string;
  role: TransportRole;
  /** The peer's connection to the server broke, so it may well be back. */
  isLost: boolean;
}

/** Tells apart successive attempts to connect the same two peers. */
interface MeshPayload {
  meshId: number;
  connectionId: number;
}

export interface OfferPayload extends MeshPayload {
  offer: RTCSessionDescriptionInit;
}

export interface AnswerPayload extends MeshPayload {
  answer: RTCSessionDescriptionInit;
}

export interface IceCandidatePayload extends MeshPayload {
  candidate: RTCIceCandidateInit;
}

export interface ClientToServerEvents {
  offer: (payload: OfferPayload) => void;
  answer: (payload: AnswerPayload) => void;
  "ice-candidate": (payload: IceCandidatePayload) => void;
}

export interface ServerToClientEvents extends ClientToServerEvents {
  "room-ready": (payload: RoomReadyPayload) => void;
  "join-rejected": (payload: JoinRejectedPayload) => void;
  "peer-left": (payload: PeerLeftPayload) => void;
}

export interface SignalingClientLike {
  fetchRoomId(): Promise<string>;
  fetchIceServers(): Promise<RTCIceServer[]>;
  joinRoom(payload: JoinRoomPayload): void;
  /** Leaves the room and joins it again after a delay. */
  rejoinRoom(delayMs: number): void;
  emit<K extends keyof ClientToServerEvents>(
    event: K,
    ...args: Parameters<ClientToServerEvents[K]>
  ): void;
  on<K extends keyof ServerToClientEvents>(
    event: K,
    handler: ServerToClientEvents[K]
  ): void;
  onStatusChange(handler: (status: SignalingStatus) => void): void;
  onLatencyChange(handler: (latencyMs: number | null) => void): void;
  dispose(): void;
}

// Transfer protocol: what the peers say to each other over data channels.
// Every message names its transfer, so nothing from one file can be mistaken
// for part of another.

export type TransferMessage =
  | { type: "file-offer"; transferId: number; metadata: TransferMetadata }
  | {
      type: "file-accept";
      transferId: number;
      writeMode: WriteMode;
      compressionMode: CompressionMode;
      /** Repeated with a higher number as the transfer goes on. */
      savedChunks: number;
    }
  | { type: "chunk-ack"; transferId: number; index: number }
  | { type: "file-complete"; transferId: number }
  | { type: "file-cancel"; transferId: number; reason: string };

export interface DataFrame {
  transferId: number;
  index: number;
  encoding: ChunkEncoding;
  originalByteLength: number;
  payload: Uint8Array;
}

export interface PeerMeshConfig {
  role: TransportRole;
  peerConnectionCount: number;
  dataChannelsPerConnection: number;
  dataChannelHighWaterMark: number;
  dataChannelLowWaterMark: number;
}

export interface PeerMeshHandlers {
  onIceCandidate(candidate: RTCIceCandidateInit, connectionId: number): void;
  onStatusChange(status: PeerStatus): void;
  onData(data: string | ArrayBuffer, channel: RTCDataChannel): void;
  /**
   * Whatever was sent on these channels may not have arrived. They can still
   * recover, so it may also arrive later.
   */
  onChannelsLost(channels: RTCDataChannel[]): void;
  /** `pickChannel` may return a channel again. */
  onWritable(): void;
}

export interface PeerMeshLike {
  readonly connectionCount: number;
  readonly status: PeerStatus;
  createOffer(connectionId: number): Promise<RTCSessionDescriptionInit>;
  acceptOffer(
    connectionId: number,
    offer: RTCSessionDescriptionInit
  ): Promise<RTCSessionDescriptionInit>;
  applyAnswer(
    connectionId: number,
    answer: RTCSessionDescriptionInit
  ): Promise<void>;
  addIceCandidate(
    connectionId: number,
    candidate: RTCIceCandidateInit
  ): Promise<void>;
  /**
   * The channel to send a chunk on next, or null if none has room.
   * @param maxConnections how many of the working connections to use
   */
  pickChannel(maxConnections: number): RTCDataChannel | null;
  /** The channel that is likely to deliver a control message the fastest. */
  getControlChannel(): RTCDataChannel | null;
  dispose(): void;
}

export type PeerGoneReason = "left" | "lost" | "unreachable";

export interface PeerLinkHandlers {
  onStateChange(
    state: Partial<
      Pick<
        TransferState,
        | "isConnected"
        | "signalingStatus"
        | "signalingLatencyMs"
        | "peerStatus"
        | "connectionStage"
      >
    >
  ): void;
  /** Messages can be exchanged, for the first time or again. */
  onOpen(): void;
  onMessage(message: TransferMessage): void;
  onFrame(frame: DataFrame, reply: (message: TransferMessage) => void): void;
  onChannelsLost(channels: RTCDataChannel[]): void;
  onWritable(): void;
  onPeerGone(reason: PeerGoneReason): void;
  onJoinRejected(reason: JoinRejectedReason): void;
}

export interface PeerLinkLike {
  readonly isOpen: boolean;
  /** Opens a new room as the sender and returns its code. */
  openRoom(): Promise<string>;
  /** Joins an existing room as the receiver. */
  joinRoom(room: string): Promise<void>;
  /** See PeerMeshLike. */
  pickChannel(maxConnections: number): RTCDataChannel | null;
  /** Sends a control message if the link is open, and drops it otherwise. */
  send(message: TransferMessage): void;
  dispose(): void;
}

export type CreatePeerLink = (
  role: TransportRole,
  handlers: PeerLinkHandlers
) => PeerLinkLike;

export interface TransferStoreAdapter {
  update(state: Partial<TransferState>): void;
  resetTransfer(): void;
  /** Resets the store and ignores everything the session does afterwards. */
  detach(): void;
}

export interface TransferWriter {
  readonly writeMode: WriteMode;
  prepare(metadata: TransferMetadata): Promise<string | null>;
  writeChunk(chunk: Uint8Array): Promise<void>;
  finalize(metadata: TransferMetadata, resolvedFileName: string | null): Promise<number>;
  abort(): Promise<void>;
}
