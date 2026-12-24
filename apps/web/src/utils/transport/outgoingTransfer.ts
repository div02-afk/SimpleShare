import type { CompressionMode, TransferMetadata } from "../../types/transfer";
import {
  createCompressionProbeState,
  shouldUseCompressedChunk,
  type CompressionAdapter,
} from "./compression";
import { MAX_UNACKNOWLEDGED_CHUNKS } from "./config";
import { encodeFrame } from "./frameProtocol";
import type { ChunkEncoding } from "./types";

interface OutgoingTransferOptions {
  transferId: number;
  file: File;
  metadata: TransferMetadata;
  compressionMode: CompressionMode;
  compressionAdapter: CompressionAdapter;
  pickChannel: () => RTCDataChannel | null;
  onProgress: (acknowledgedBytes: number) => void;
  onFailed: (error: Error) => void;
}

/**
 * Sends the chunks of an accepted file. Every chunk counts as undelivered
 * until the receiver acknowledges it, and is sent again if the channel that
 * carried it breaks down first.
 */
export class OutgoingTransfer {
  private nextIndex = 0;

  private readonly channelsByUnacknowledgedChunk = new Map<
    number,
    RTCDataChannel
  >();

  private readonly chunksToResend = new Set<number>();

  private acknowledgedBytes = 0;

  private readonly compressionProbeState = createCompressionProbeState();

  private isStopped = false;

  /** Resumes sending if it is waiting for something to change. */
  private wakeUp: () => void = () => {};

  constructor(private readonly options: OutgoingTransferOptions) {}

  start(): void {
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
    this.wakeUp();
  }

  acknowledge(index: number): void {
    // Chunks that were sent more than once are acknowledged more than once.
    if (
      this.channelsByUnacknowledgedChunk.delete(index) ||
      this.chunksToResend.delete(index)
    ) {
      const { start, end } = this.getChunkRange(index);
      this.acknowledgedBytes += end - start;
      this.options.onProgress(this.acknowledgedBytes);
      this.wakeUp();
    }
  }

  handleChannelsLost(channels: RTCDataChannel[]): void {
    const lostChannels = new Set(channels);
    for (const [index, channel] of this.channelsByUnacknowledgedChunk) {
      if (lostChannels.has(channel)) {
        this.channelsByUnacknowledgedChunk.delete(index);
        this.chunksToResend.add(index);
      }
    }
    this.wakeUp();
  }

  handleWritable(): void {
    this.wakeUp();
  }

  private async sendChunks(): Promise<void> {
    while (!this.isStopped) {
      const index = this.takeNextChunk();
      if (index === null) {
        await this.waitForChange();
        continue;
      }

      const frame = await this.createFrame(index);
      while (!this.isStopped && !this.trySend(index, frame)) {
        await this.waitForChange();
      }
    }
  }

  /**
   * Must stay synchronous: a channel that breaks after it was picked, but
   * before the chunk is on record, would take the chunk with it.
   */
  private trySend(index: number, frame: ArrayBuffer): boolean {
    const channel = this.options.pickChannel();
    if (!channel) {
      return false;
    }

    channel.send(frame);
    this.channelsByUnacknowledgedChunk.set(index, channel);
    return true;
  }

  private takeNextChunk(): number | null {
    // The receiver may need these before it can acknowledge anything else, so
    // they must not wait for the number of unacknowledged chunks to go down.
    const [chunkToResend] = this.chunksToResend;
    if (chunkToResend !== undefined) {
      this.chunksToResend.delete(chunkToResend);
      return chunkToResend;
    }

    if (
      this.nextIndex < this.options.metadata.totalChunks &&
      this.channelsByUnacknowledgedChunk.size < MAX_UNACKNOWLEDGED_CHUNKS
    ) {
      this.nextIndex += 1;
      return this.nextIndex - 1;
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
    const { encoding, payload } = await this.compressChunk(chunk);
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

  private async compressChunk(
    chunk: Uint8Array
  ): Promise<{ encoding: ChunkEncoding; payload: Uint8Array }> {
    if (
      this.options.compressionMode !== "none" &&
      !this.compressionProbeState.disabledForRemainder
    ) {
      const payload = await this.options.compressionAdapter.deflate(chunk);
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
