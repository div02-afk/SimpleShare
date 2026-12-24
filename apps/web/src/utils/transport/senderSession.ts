import posthog from "posthog-js";
import type {
  CompressionMode,
  TransferMetadata,
  WriteMode,
} from "../../types/transfer";
import {
  DEFAULT_COMPRESSION_MODE,
  FflateCompressionAdapter,
  isCompressionEligibleFile,
  type CompressionAdapter,
} from "./compression";
import { DEFAULT_CHUNK_SIZE } from "./config";
import OutgoingTransfer from "./outgoingTransfer";
import PeerLink from "./peerLink";
import type {
  CreatePeerLink,
  PeerGoneReason,
  PeerLinkLike,
  TransferMessage,
  TransferStoreAdapter,
} from "./types";

interface SenderSessionDependencies {
  createPeerLink?: CreatePeerLink;
  compressionAdapter?: CompressionAdapter;
}

interface OfferedFile {
  transferId: number;
  file: File;
  metadata: TransferMetadata;
  /** Null until the receiver accepts the file. */
  transfer: OutgoingTransfer | null;
}

const PEER_GONE_MESSAGES: Record<PeerGoneReason, string> = {
  left: "Receiver left the room.",
  lost: "The connection to the receiver was lost and could not be recovered.",
  unreachable: "Unable to establish a peer-to-peer connection to the receiver.",
};

/** Opens a room and sends files, one at a time, to whoever joins it. */
export class SenderSession {
  private readonly link: PeerLinkLike;

  private readonly compressionAdapter: CompressionAdapter;

  private roomId: string | null = null;

  private lastTransferId = 0;

  private offered: OfferedFile | null = null;

  /**
   * The latest thing the receiver has to know. Repeated whenever it may have
   * been missed, so it has to be safe to receive more than once.
   */
  private announcement: TransferMessage | null = null;

  constructor(
    private readonly store: TransferStoreAdapter,
    dependencies: SenderSessionDependencies = {}
  ) {
    this.compressionAdapter =
      dependencies.compressionAdapter ?? new FflateCompressionAdapter();

    const createPeerLink: CreatePeerLink =
      dependencies.createPeerLink ??
      ((role, handlers) => new PeerLink(role, handlers));
    this.link = createPeerLink("sender", {
      onStateChange: (state) => {
        this.store.update(state);
      },
      onOpen: () => {
        this.repeatAnnouncement();
      },
      onMessage: (message) => {
        this.handleMessage(message);
      },
      onFrame: () => {
        // Receivers do not send files.
      },
      onChannelsLost: (channels) => {
        this.offered?.transfer?.handleChannelsLost(channels);
        this.repeatAnnouncement();
      },
      onWritable: () => {
        this.offered?.transfer?.handleWritable();
      },
      onPeerGone: (reason) => {
        this.handlePeerGone(reason);
      },
      onJoinRejected: () => {
        this.store.update({
          transferStatus: "failed",
          error:
            "This share code is already in use. Reload the page to get a new one.",
        });
      },
    });
  }

  /** Can be called again if it fails. */
  async init(): Promise<{ roomId: string }> {
    this.roomId = await this.link.openRoom();
    return { roomId: this.roomId };
  }

  /** Replaces the previous file if the receiver has not accepted it yet. */
  sendFile(file: File): void {
    if (
      !this.link.isOpen ||
      this.offered?.transfer ||
      this.offered?.file === file
    ) {
      return;
    }

    this.lastTransferId += 1;
    const transferId = this.lastTransferId;
    const metadata: TransferMetadata = {
      type: file.type,
      size: file.size,
      name: file.name,
      chunkSize: DEFAULT_CHUNK_SIZE,
      totalChunks: Math.ceil(file.size / DEFAULT_CHUNK_SIZE),
      compressionMode:
        this.compressionAdapter.isSupported() &&
        isCompressionEligibleFile(file.name, file.type)
          ? DEFAULT_COMPRESSION_MODE
          : "none",
    };

    this.offered = { transferId, file, metadata, transfer: null };
    this.store.resetTransfer();
    this.store.update({
      transferSize: file.size,
      transferStatus: "awaiting-receiver",
    });
    this.announce({ type: "file-offer", transferId, metadata });
  }

  dispose(): void {
    this.offered?.transfer?.stop();
    this.offered = null;
    this.link.dispose();
    this.store.detach();
  }

  private handleMessage(message: TransferMessage): void {
    const { offered } = this;
    if (message.transferId !== offered?.transferId) {
      return;
    }

    switch (message.type) {
      case "file-accept":
        this.startTransfer(offered, message.writeMode, message.compressionMode);
        // Receivers opened before this was added do not report it.
        offered.transfer?.handleSaved(message.savedChunks ?? Infinity);
        break;

      case "chunk-ack":
        offered.transfer?.acknowledge(message.index);
        break;

      case "file-complete":
        this.endTransfer();
        this.store.update({
          sizeReceived: offered.metadata.size,
          transferStatus: "completed",
        });
        break;

      case "file-cancel":
        this.fail(`The receiver stopped the transfer: ${message.reason}`);
        break;

      default:
        break;
    }
  }

  private startTransfer(
    offered: OfferedFile,
    writeMode: WriteMode,
    compressionMode: CompressionMode
  ): void {
    if (offered.transfer) {
      return;
    }

    const { transferId, file, metadata } = offered;
    const showFinalizing = () => {
      this.store.update({ transferStatus: "finalizing-write" });
    };

    this.store.update({
      writeMode,
      transferStatus:
        writeMode === "blob-fallback"
          ? "fallback-buffering"
          : "streaming-direct-write",
    });
    offered.transfer = new OutgoingTransfer({
      transferId,
      file,
      metadata,
      compressionMode,
      compressionAdapter: this.compressionAdapter,
      pickChannel: (maxConnections) => this.link.pickChannel(maxConnections),
      onProgress: (sizeReceived) => {
        this.store.update({ sizeReceived });
        if (sizeReceived === metadata.size) {
          showFinalizing();
        }
      },
      onFailed: ({ message }) => {
        this.fail(message);
        this.announce({ type: "file-cancel", transferId, reason: message });
      },
    });
    offered.transfer.start();
    if (metadata.size === 0) {
      showFinalizing();
    }
  }

  private handlePeerGone(reason: PeerGoneReason): void {
    if (this.offered || reason === "unreachable") {
      this.fail(PEER_GONE_MESSAGES[reason]);
    }

    // The next receiver has nothing to do with it.
    this.announcement = null;
  }

  private fail(errorMessage: string): void {
    this.endTransfer();
    this.store.update({ transferStatus: "failed", error: errorMessage });
    posthog.capture("transfer_failure", {
      room_id: this.roomId,
      role: "sender",
      error_message: errorMessage,
    });
  }

  private endTransfer(): void {
    this.offered?.transfer?.stop();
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

export default SenderSession;
