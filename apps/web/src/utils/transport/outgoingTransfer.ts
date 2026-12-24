import type { CompressionMode, TransferMetadata } from "../../types/transfer";
import {
  createCompressionProbeState,
  shouldUseCompressedChunk,
  type CompressionAdapter,
} from "./compression";
import {
  BYTES_PER_CONNECTION,
  CHUNKS_IN_FLIGHT_PER_CONNECTION,
  DEFAULT_PEER_CONNECTION_COUNT,
  MAX_UNSAVED_CHUNKS,
  MIN_CONNECTIONS_IN_USE,
  MIN_OVERDUE_MS,
  OVERDUE_CHECK_INTERVAL_MS,
  OVERDUE_FACTOR,
  RECENT_DELIVERIES_MS,
} from "./config";
import { encodeFrame } from "./frameProtocol";
import type { ChunkEncoding } from "./types";

interface OutgoingTransferOptions {
  transferId: number;
  file: File;
  metadata: TransferMetadata;
  compressionMode: CompressionMode;
  compressionAdapter: CompressionAdapter;
  pickChannel: (maxConnections: number) => RTCDataChannel | null;
  onProgress: (acknowledgedBytes: number) => void;
  onFailed: (error: Error) => void;
}

interface SentChunk {
  channel: RTCDataChannel;
  sentAt: number;
  byteLength: number;
  /** How often it was sent before because it took too long. */
  retries: number;
}

/**
 * Sends the chunks of an accepted file, each on whichever channel has the
 * least to do.
 *
 * A chunk counts as undelivered until the receiver acknowledges it. It is sent
 * again if its channel breaks down, or if it takes much longer than others:
 * the receiver can only save chunks in order, so a single connection that got
 * stuck would soon leave all others with nothing to do.
 */
export class OutgoingTransfer {
  private nextIndex = 0;

  /** Chunks the receiver has not acknowledged, oldest first. */
  private readonly sentChunks = new Map<number, SentChunk>();

  /** Chunks to send again, with the number of retries. */
  private readonly chunksToResend = new Map<number, number>();

  /** How many chunks are safe on the receiver's side, from the start. */
  private savedChunks = 0;

  /** Moving average, or null until the first chunk has arrived. */
  private deliveryMs: number | null = null;

  /** Assumes a fast network until proven otherwise, see getRecentBytes. */
  private recentDeliveries = {
    bytes: DEFAULT_PEER_CONNECTION_COUNT * BYTES_PER_CONNECTION,
    updatedAt: performance.now(),
  };

  private overdueInterval: ReturnType<typeof setInterval> | null = null;

  private acknowledgedBytes = 0;

  private readonly compressionProbeState = createCompressionProbeState();

  private isStopped = false;

  /** Resumes sending if it is waiting for something to change. */
  private wakeUp: () => void = () => {};

  constructor(private readonly options: OutgoingTransferOptions) {}

  start(): void {
    this.overdueInterval = setInterval(() => {
      this.resendOverdueChunks();
    }, OVERDUE_CHECK_INTERVAL_MS);
    this.sendChunks().catch((error: unknown) => {
      if (!this.isStopped) {
        this.stop();
        this.options.onFailed(
          error instanceof Error ? error : new Error("Unable to send the file.")
        );
      }
    });
  }

  stop(): void {
    this.isStopped = true;
    if (this.overdueInterval !== null) {
      clearInterval(this.overdueInterval);
      this.overdueInterval = null;
    }
    this.wakeUp();
  }

  acknowledge(index: number): void {
    const sentChunk = this.sentChunks.get(index);
    if (sentChunk) {
      this.recentDeliveries = {
        bytes: this.getRecentBytes() + sentChunk.byteLength,
        updatedAt: performance.now(),
      };
    }
    if (sentChunk?.retries === 0) {
      const deliveryMs = performance.now() - sentChunk.sentAt;
      this.deliveryMs =
        this.deliveryMs === null
          ? deliveryMs
          : this.deliveryMs + (deliveryMs - this.deliveryMs) / 8;
    }

    // Chunks that were sent more than once are acknowledged more than once.
    if (this.sentChunks.delete(index) || this.chunksToResend.delete(index)) {
      const { start, end } = this.getChunkRange(index);
      this.acknowledgedBytes += end - start;
      this.options.onProgress(this.acknowledgedBytes);
      this.wakeUp();
    }
  }

  handleSaved(savedChunks: number): void {
    this.savedChunks = Math.max(this.savedChunks, savedChunks);
    this.wakeUp();
  }

  handleChannelsLost(channels: RTCDataChannel[]): void {
    const lostChannels = new Set(channels);
    this.resendChunks(({ channel }) =>
      lostChannels.has(channel) ? 0 : null
    );
  }

  handleWritable(): void {
    this.wakeUp();
  }

  /** How much has arrived, counting less the longer ago that was. */
  private getRecentBytes(): number {
    const { bytes, updatedAt } = this.recentDeliveries;
    return (
      bytes * Math.exp((updatedAt - performance.now()) / RECENT_DELIVERIES_MS)
    );
  }

  /** Depends on the speed of the network, see MIN_CONNECTIONS_IN_USE. */
  private getConnectionsInUse(): number {
    return Math.min(
      Math.max(
        Math.ceil(this.getRecentBytes() / BYTES_PER_CONNECTION),
        MIN_CONNECTIONS_IN_USE
      ),
      DEFAULT_PEER_CONNECTION_COUNT
    );
  }

  private getMaxChunksInFlight(): number {
    // Until a chunk has arrived, the network may turn out to be slow.
    return this.acknowledgedBytes === 0
      ? this.getConnectionsInUse()
      : this.getConnectionsInUse() * CHUNKS_IN_FLIGHT_PER_CONNECTION;
  }

  private resendOverdueChunks(): void {
    if (this.deliveryMs === null) {
      return;
    }

    const now = performance.now();
    const overdueMs = Math.max(MIN_OVERDUE_MS, this.deliveryMs * OVERDUE_FACTOR);
    this.resendChunks(({ sentAt, retries }) =>
      now - sentAt > overdueMs * 2 ** retries ? retries + 1 : null
    );
  }

  /** @param getRetries returns null for chunks that should not be sent again */
  private resendChunks(getRetries: (chunk: SentChunk) => number | null): void {
    for (const [index, chunk] of this.sentChunks) {
      const retries = getRetries(chunk);
      if (retries !== null) {
        this.sentChunks.delete(index);
        this.chunksToResend.set(index, retries);
      }
    }
    this.wakeUp();
  }

  private async sendChunks(): Promise<void> {
    while (!this.isStopped) {
      const next = this.takeNextChunk();
      if (next === null) {
        await this.waitForChange();
        continue;
      }

      const { index, retries } = next;
      const frame = await this.createFrame(index);
      while (!this.isStopped && !this.trySend(index, retries, frame)) {
        await this.waitForChange();
      }
    }
  }

  /**
   * Must stay synchronous: a channel that breaks after it was picked, but
   * before the chunk is on record, would take the chunk with it.
   */
  private trySend(index: number, retries: number, frame: ArrayBuffer): boolean {
    const channel = this.options.pickChannel(this.getConnectionsInUse());
    if (!channel) {
      return false;
    }

    channel.send(frame);
    this.sentChunks.set(index, {
      channel,
      sentAt: performance.now(),
      byteLength: frame.byteLength,
      retries,
    });
    return true;
  }

  private takeNextChunk(): { index: number; retries: number } | null {
    // The receiver may need these before it can save anything else, so they
    // must not wait for the number of saved chunks to go up.
    const [chunkToResend] = this.chunksToResend;
    if (chunkToResend) {
      const [index, retries] = chunkToResend;
      this.chunksToResend.delete(index);
      return { index, retries };
    }

    if (
      this.nextIndex < this.options.metadata.totalChunks &&
      this.nextIndex < this.savedChunks + MAX_UNSAVED_CHUNKS &&
      this.sentChunks.size < this.getMaxChunksInFlight()
    ) {
      this.nextIndex += 1;
      return { index: this.nextIndex - 1, retries: 0 };
    }

    return null;
  }

  private waitForChange(): Promise<void> {
    return new Promise((resolve) => {
      this.wakeUp = resolve;
    });
  }

  private getChunkRange(index: number): { start: number; end: number } {
    const { chunkSize, size } = this.options.metadata;
    const start = index * chunkSize;
    return { start, end: Math.min(start + chunkSize, size) };
  }

  private async createFrame(index: number): Promise<ArrayBuffer> {
    const chunk = await this.readChunk(index);
    const { encoding, payload } = this.compressChunk(chunk);
    return encodeFrame({
      transferId: this.options.transferId,
      index,
      encoding,
      originalByteLength: chunk.byteLength,
      payload,
    });
  }

  private async readChunk(index: number): Promise<Uint8Array> {
    const { start, end } = this.getChunkRange(index);
    try {
      return new Uint8Array(
        await this.options.file.slice(start, end).arrayBuffer()
      );
    } catch {
      throw new Error(
        "The file could not be read. It may have been changed, moved or deleted."
      );
    }
  }

  private compressChunk(chunk: Uint8Array): {
    encoding: ChunkEncoding;
    payload: Uint8Array;
  } {
    if (
      this.options.compressionMode !== "none" &&
      !this.compressionProbeState.disabledForRemainder
    ) {
      const payload = this.options.compressionAdapter.deflate(chunk);
      const { useCompressed } = shouldUseCompressedChunk(
        this.compressionProbeState,
        chunk.byteLength,
        payload.byteLength
      );
      if (useCompressed) {
        return { encoding: "deflate", payload };
      }
    }

    return { encoding: "raw", payload: chunk };
  }
}

export default OutgoingTransfer;
