import type { TransferMetadata } from "../../types/transfer";
import type { CompressionAdapter } from "./compression";
import type { DataFrame, TransferWriter } from "./types";

interface IncomingTransferOptions {
  metadata: TransferMetadata;
  resolvedFileName: string | null;
  /** Has to be prepared already. */
  writer: TransferWriter;
  compressionAdapter: CompressionAdapter;
  onProgress: (receivedBytes: number, writtenBytes: number) => void;
  onFinalizing: () => void;
  onCompleted: () => void;
  onFailed: (error: Error) => void;
}

interface PendingChunk {
  /** Null until it is decompressed. */
  data: Uint8Array | null;
  acknowledge: () => void;
}

/** Puts the chunks of an accepted file back in order and saves them. */
export class IncomingTransfer {
  private readonly pendingChunks = new Map<number, PendingChunk>();

  private nextIndex = 0;

  private receivedBytes = 0;

  private writtenBytes = 0;

  private isWriting = false;

  private isStopped = false;

  constructor(private readonly options: IncomingTransferOptions) {}

  /** From here on, the sender is no longer needed. */
  get hasEverything(): boolean {
    return (
      this.nextIndex + this.pendingChunks.size ===
      this.options.metadata.totalChunks
    );
  }

  start(): void {
    // An empty file has no chunks that would trigger this.
    void this.run(() => this.writePendingChunks());
  }

  /** @param acknowledge called once the chunk is saved */
  receive(frame: DataFrame, acknowledge: () => void): void {
    void this.run(() => this.handleChunk(frame, acknowledge));
  }

  abort(): void {
    this.isStopped = true;
    this.pendingChunks.clear();
    this.options.writer.abort().catch(() => {
      // There is nothing left to clean up.
    });
  }

  private async run(step: () => Promise<void>): Promise<void> {
    try {
      if (!this.isStopped) {
        await step();
      }
    } catch (error) {
      if (!this.isStopped) {
        this.abort();
        this.options.onFailed(
          error instanceof Error
            ? error
            : new Error("Unable to save the received file.")
        );
      }
    }
  }

  private async handleChunk(
    { index, encoding, originalByteLength, payload }: DataFrame,
    acknowledge: () => void
  ): Promise<void> {
    if (
      originalByteLength === 0 ||
      originalByteLength !== this.getChunkByteLength(index)
    ) {
      throw new Error("Received a chunk that does not belong to the file.");
    }

    if (index < this.nextIndex) {
      // It was sent again because the acknowledgement did not arrive.
      acknowledge();
      return;
    }

    const duplicate = this.pendingChunks.get(index);
    if (duplicate) {
      duplicate.acknowledge = acknowledge;
      return;
    }

    const chunk: PendingChunk = { data: null, acknowledge };
    this.pendingChunks.set(index, chunk);
    this.receivedBytes += originalByteLength;
    this.reportProgress();

    chunk.data =
      encoding === "raw"
        ? payload
        : await this.options.compressionAdapter.inflate(
            payload,
            originalByteLength
          );
    await this.writePendingChunks();
  }

  private async writePendingChunks(): Promise<void> {
    if (this.isWriting) {
      return;
    }

    this.isWriting = true;
    const { metadata, resolvedFileName, writer } = this.options;

    for (;;) {
      const chunk = this.pendingChunks.get(this.nextIndex);
      if (this.isStopped || !chunk?.data) {
        break;
      }

      await writer.writeChunk(chunk.data);
      if (this.isStopped) {
        return;
      }

      this.pendingChunks.delete(this.nextIndex);
      this.nextIndex += 1;
      this.writtenBytes += chunk.data.byteLength;
      chunk.acknowledge();
      this.reportProgress();
    }

    if (!this.isStopped && this.nextIndex === metadata.totalChunks) {
      this.options.onFinalizing();
      await writer.finalize(metadata, resolvedFileName);
      if (!this.isStopped) {
        this.isStopped = true;
        this.options.onCompleted();
      }
      return;
    }

    this.isWriting = false;
  }

  private getChunkByteLength(index: number): number {
    const { chunkSize, size } = this.options.metadata;
    return Math.min(chunkSize, size - index * chunkSize);
  }

  private reportProgress(): void {
    this.options.onProgress(this.receivedBytes, this.writtenBytes);
  }
}

export default IncomingTransfer;
