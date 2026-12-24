import posthog from "posthog-js";
import type { TransferMetadata } from "../../types/transfer";
import {
  DEFAULT_COMPRESSION_MODE,
  FflateCompressionAdapter,
  resolveCompressionMode,
  type CompressionAdapter,
} from "./compression";
import IncomingTransfer from "./incomingTransfer";
import PeerLink from "./peerLink";
import {
  BlobFallbackWriter,
  StreamFileWriter,
  supportsDirectFileWrite,
} from "./receiverWriters";
import type {
  CreatePeerLink,
  DataFrame,
  JoinRejectedReason,
  PeerGoneReason,
  PeerLinkLike,
  TransferMessage,
  TransferStoreAdapter,
  TransferWriter,
} from "./types";

interface ReceiverSessionDependencies {
  createPeerLink?: CreatePeerLink;
  createStreamWriter?: () => TransferWriter;
  createFallbackWriter?: () => TransferWriter;
  compressionAdapter?: CompressionAdapter;
}

interface OfferedFile {
  transferId: number;
  metadata: TransferMetadata;
  /** Whether the user is being asked where to save the file. */
  isChoosingDestination: boolean;
  /** Null until the user has chosen where to save the file. */
  transfer: IncomingTransfer | null;
}

const PEER_GONE_MESSAGES: Record<PeerGoneReason, string> = {
  left: "Sender left the room.",
  lost: "The connection to the sender was lost and could not be recovered.",
  unreachable: "Unable to establish a peer-to-peer connection to the sender.",
};

const JOIN_REJECTED_MESSAGES: Record<JoinRejectedReason, string> = {
  "sender-not-found": "Share code not found or already expired.",
  "duplicate-role": "A receiver is already connected to this room.",
  "room-full": "This room already has both participants.",
};

/** Joins the room of a sender and saves the files it offers. */
export class ReceiverSession {
  private readonly link: PeerLinkLike;

  private readonly createStreamWriter: () => TransferWriter;

  private readonly createFallbackWriter: () => TransferWriter;

  private readonly compressionAdapter: CompressionAdapter;

  private roomId: string | null = null;

  private isDisposed = false;

  /** Transfers are numbered in ascending order. */
  private lastTransferId = 0;

  private offered: OfferedFile | null = null;

  /**
   * The latest thing the sender has to know. Repeated whenever it may have
   * been missed, so it has to be safe to receive more than once.
   */
  private announcement: TransferMessage | null = null;

  constructor(
    private readonly store: TransferStoreAdapter,
    dependencies: ReceiverSessionDependencies = {}
  ) {
    this.compressionAdapter =
      dependencies.compressionAdapter ?? new FflateCompressionAdapter();
    this.createStreamWriter =
      dependencies.createStreamWriter ?? (() => new StreamFileWriter());
    this.createFallbackWriter =
      dependencies.createFallbackWriter ?? (() => new BlobFallbackWriter());

    const createPeerLink: CreatePeerLink =
      dependencies.createPeerLink ??
      ((role, handlers) => new PeerLink(role, handlers));
    this.link = createPeerLink("receiver", {
      onStateChange: (state) => {
        this.store.update(state);
      },
      onOpen: () => {
        this.repeatAnnouncement();
      },
      onMessage: (message) => {
        this.handleMessage(message);
      },
      onFrame: (frame, reply) => {
        this.handleFrame(frame, reply);
      },
      onChannelsLost: () => {
        this.repeatAnnouncement();
      },
      onWritable: () => {
        // Only files are large enough to wait for this.
      },
      onPeerGone: (reason) => {
        this.handlePeerGone(reason);
      },
      onJoinRejected: (reason) => {
        this.fail(JOIN_REJECTED_MESSAGES[reason]);
      },
    });
  }

  async connect(roomId: string): Promise<void> {
    this.roomId = roomId;

    try {
      await this.link.joinRoom(roomId);
    } catch (error) {
      if (!this.isDisposed) {
        this.fail(
          error instanceof Error ? error.message : "Unable to join the room."
        );
      }
    }
  }

  supportsDirectFileWrite(): boolean {
    return supportsDirectFileWrite();
  }

  /** Can be called again if the user does not choose a destination. */
  async prepareDownload(): Promise<void> {
    const { offered } = this;
    if (!offered || offered.transfer || offered.isChoosingDestination) {
      return;
    }

    const { metadata } = offered;
    const writer = this.supportsDirectFileWrite()
      ? this.createStreamWriter()
      : this.createFallbackWriter();
    offered.isChoosingDestination = true;

    try {
      const resolvedFileName = await writer.prepare(metadata);
      if (this.offered === offered) {
        this.startTransfer(offered, writer, resolvedFileName);
      } else {
        await writer.abort();
      }
    } catch (error) {
      if (this.offered === offered) {
        this.store.update({ error: getDestinationErrorMessage(error) });
      }
    } finally {
      offered.isChoosingDestination = false;
    }
  }

  dispose(): void {
    this.isDisposed = true;
    this.offered?.transfer?.abort();
    this.offered = null;
    this.link.dispose();
    this.store.detach();
  }

  private handleMessage(message: TransferMessage): void {
    if (message.type === "file-offer") {
      this.handleOffer(message.transferId, message.metadata);
    } else if (
      message.type === "file-cancel" &&
      message.transferId === this.offered?.transferId
    ) {
      this.fail(`The sender stopped the transfer: ${message.reason}`);
    }
  }

  private handleOffer(transferId: number, metadata: TransferMetadata): void {
    if (transferId <= this.lastTransferId) {
      return;
    }

    this.endTransfer();
    this.lastTransferId = transferId;
    this.offered = {
      transferId,
      metadata,
      isChoosingDestination: false,
      transfer: null,
    };
    this.store.resetTransfer();
    this.store.update({
      metadata,
      transferSize: metadata.size,
      transferStatus: "awaiting-save",
      resolvedFileName: metadata.name,
    });
  }

  private handleFrame(
    frame: DataFrame,
    reply: (message: TransferMessage) => void
  ): void {
    const { offered } = this;
    if (frame.transferId === offered?.transferId) {
      const { transferId, index } = frame;
      offered.transfer?.receive(frame, () => {
        reply({ type: "chunk-ack", transferId, index });
      });
    }
  }

  private startTransfer(
    offered: OfferedFile,
    writer: TransferWriter,
    resolvedFileName: string | null
  ): void {
    const { transferId, metadata } = offered;
    const { writeMode } = writer;
    const accept = (savedChunks: number) => {
      this.announce({
        type: "file-accept",
        transferId,
        writeMode,
        compressionMode: resolveCompressionMode(
          metadata.compressionMode,
          this.compressionAdapter.isSupported()
            ? DEFAULT_COMPRESSION_MODE
            : "none"
        ),
        savedChunks,
      });
    };

    offered.transfer = new IncomingTransfer({
      metadata,
      resolvedFileName,
      writer,
      compressionAdapter: this.compressionAdapter,
      onProgress: (sizeReceived, bytesWritten) => {
        this.store.update({ sizeReceived, bytesWritten });
      },
      onSaved: accept,
      onFinalizing: () => {
        this.store.update({ transferStatus: "finalizing-write" });
      },
      onCompleted: () => {
        this.endTransfer();
        this.store.update({ transferStatus: "completed" });
        this.announce({ type: "file-complete", transferId });
        posthog.capture("transfer_success", {
          room_id: this.roomId,
          role: "receiver",
          data_transferred_bytes: metadata.size,
        });
      },
      onFailed: ({ message }) => {
        this.fail(message);
        this.announce({ type: "file-cancel", transferId, reason: message });
      },
    });

    this.store.update({
      writeMode,
      resolvedFileName,
      error: null,
      transferStatus:
        writeMode === "blob-fallback"
          ? "fallback-buffering"
          : "streaming-direct-write",
    });
    accept(0);
    offered.transfer.start();
  }

  private handlePeerGone(reason: PeerGoneReason): void {
    const message = PEER_GONE_MESSAGES[reason];
    if (this.offered?.transfer?.hasEverything) {
      // Saving the file no longer takes a sender.
      return;
    }

    if (this.offered || reason === "unreachable") {
      this.fail(message);
    } else if (this.lastTransferId === 0) {
      this.store.update({ transferStatus: "failed", error: message });
    }
  }

  private fail(errorMessage: string): void {
    this.endTransfer();
    this.store.update({ transferStatus: "failed", error: errorMessage });
    posthog.capture("transfer_failure", {
      room_id: this.roomId,
      role: "receiver",
      error_message: errorMessage,
    });
  }

  private endTransfer(): void {
    this.offered?.transfer?.abort();
    this.offered = null;
    this.announcement = null;
  }

  private announce(message: TransferMessage): void {
    this.announcement = message;
    this.link.send(message);
  }

  private repeatAnnouncement(): void {
    if (this.announcement) {
      this.link.send(this.announcement);
    }
  }
}

function getDestinationErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) {
    return "Unable to open the destination file.";
  }

  return error.name === "AbortError"
    ? "Save selection was cancelled."
    : error.message;
}

export default ReceiverSession;
