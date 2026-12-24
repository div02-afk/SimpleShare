export type TransferStatus =
  | "idle"
  | "awaiting-receiver"
  | "awaiting-save"
  | "streaming-direct-write"
  | "fallback-buffering"
  | "finalizing-write"
  | "completed"
  | "failed";

export type WriteMode = "stream" | "blob-fallback";
export type TransportRole = "sender" | "receiver";
export type ConnectionStage =
  | "idle"
  | "waiting-for-peer"
  | "starting-webrtc"
  | "checking-ice";
export type SignalingStatus =
  | "connecting"
  | "connected"
  | "degraded"
  | "disconnected";
export type PeerStatus = "waiting" | "connected" | "degraded" | "disconnected";

export type CompressionMode = "none" | "adaptive-deflate-v1";

export interface TransferMetadata {
  type: string;
  size: number;
  name: string;
  chunkSize: number;
  totalChunks: number;
  compressionMode?: CompressionMode;
}

export interface TransferState {
  isConnected: boolean;
  signalingStatus: SignalingStatus;
  signalingLatencyMs: number | null;
  peerStatus: PeerStatus;
  connectionStage: ConnectionStage;
  sizeReceived: number;
  bytesWritten: number;
  transferSize: number;
  metadata: TransferMetadata | null;
  transferStatus: TransferStatus;
  writeMode: WriteMode | null;
  error: string | null;
  resolvedFileName: string | null;
}

export interface TransferActions {
  update: (state: Partial<TransferState>) => void;
  /** Clears the current transfer but keeps the state of the connection. */
  resetTransfer: () => void;
  resetAll: () => void;
}

export type TransferStore = TransferState & TransferActions;
