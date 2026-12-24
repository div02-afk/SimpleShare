import { deflateSync, inflateSync } from "fflate";
import posthog from "posthog-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TransferState, TransportRole } from "../../types/transfer";
import type { CompressionAdapter } from "./compression";
import {
  CHUNKS_IN_FLIGHT_PER_CONNECTION,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_PEER_CONNECTION_COUNT,
  MAX_UNSAVED_CHUNKS,
  MIN_CONNECTIONS_IN_USE,
} from "./config";
import {
  decodeFrame,
  decodeMessage,
  encodeMessage,
} from "./frameProtocol";
import ReceiverSession from "./receiverSession";
import SenderSession from "./senderSession";
import type {
  PeerGoneReason,
  PeerLinkHandlers,
  PeerLinkLike,
  TransferMessage,
  TransferStoreAdapter,
  TransferWriter,
} from "./types";

vi.mock("posthog-js", () => ({ default: { capture: vi.fn() } }));

type Data = string | ArrayBuffer;

/** One end of a data channel. */
class FakeChannel {
  readyState = "open";

  /** Stays open, but whatever is sent on it does not get through. */
  isStuck = false;

  /** Has no room for more. */
  isBusy = false;

  other!: FakeChannel;

  constructor(
    private readonly network: FakeNetwork,
    readonly role: TransportRole
  ) {}

  send(data: Data) {
    if (this.readyState !== "open") {
      throw new DOMException("The channel is not open.", "InvalidStateError");
    }
    this.network.transmit(this, data);
  }
}

/** Connects a sender and a receiver like PeerLink does, and breaks on demand. */
class FakeNetwork {
  readonly handlers = {} as Record<TransportRole, PeerLinkHandlers>;

  channels: FakeChannel[] = [];

  /** Decides whether something gets lost on its way. */
  loses: (data: Data, from: TransportRole) => boolean = () => false;

  /** Called right before something is delivered. */
  onDelivery: (data: Data) => void = () => {};

  sentFrames = 0;

  delayMs = 0;

  /** How many connections the sender wanted to use when it last sent. */
  connectionsInUse = 0;

  private nextChannel = 0;

  constructor(private readonly channelCount = 4) {}

  createLink = (role: TransportRole, handlers: PeerLinkHandlers): PeerLinkLike => {
    this.handlers[role] = handlers;
    const openChannels = () =>
      this.channels.filter(
        (channel) => channel.role === role && channel.readyState === "open"
      );

    const link = {
      isOpen: false,
      openRoom: async () => "ab12",
      joinRoom: async () => {},
      pickChannel: (maxConnections: number) => {
        this.connectionsInUse = maxConnections;
        const channels = openChannels().filter(({ isBusy }) => !isBusy);
        this.nextChannel += 1;
        return (channels[this.nextChannel % channels.length] ??
          null) as RTCDataChannel | null;
      },
      send: (message: TransferMessage) => {
        openChannels()[0]?.send(encodeMessage(message));
      },
      dispose: vi.fn(),
    };
    return Object.defineProperty(link, "isOpen", {
      get: () => openChannels().length > 0,
    });
  };

  connect() {
    for (let index = 0; index < this.channelCount; index += 1) {
      const sender = new FakeChannel(this, "sender");
      const receiver = new FakeChannel(this, "receiver");
      sender.other = receiver;
      receiver.other = sender;
      this.channels.push(sender, receiver);
    }
    for (const { onOpen, onWritable } of Object.values(this.handlers)) {
      onOpen();
      onWritable();
    }
  }

  /** Breaks the given number of channels, or all of them. */
  breakChannels(count = this.channelCount) {
    const broken = this.channels.splice(0, count * 2);
    broken.forEach((channel) => {
      channel.readyState = "closed";
    });
    for (const role of ["sender", "receiver"] as const) {
      this.handlers[role].onChannelsLost(
        broken.filter((channel) => channel.role === role) as never
      );
    }
  }

  transmit(from: FakeChannel, data: Data) {
    if (typeof data !== "string") {
      this.sentFrames += 1;
    }
    if (from.isStuck) {
      from.isBusy = true;
      return;
    }
    if (this.loses(data, from.role)) {
      return;
    }

    setTimeout(() => {
      const to = from.other;
      if (to.readyState !== "open") {
        return;
      }

      this.onDelivery(data);
      const handlers = this.handlers[to.role];
      if (typeof data === "string") {
        handlers.onMessage(decodeMessage(data)!);
      } else {
        handlers.onFrame(decodeFrame(data)!, (message) => {
          if (to.readyState === "open") {
            to.send(encodeMessage(message));
          }
        });
      }
    }, this.delayMs);
  }

  peerGone(reason: PeerGoneReason, ...roles: TransportRole[]) {
    this.channels.forEach((channel) => {
      channel.readyState = "closed";
    });
    this.channels = [];
    roles.forEach((role) => this.handlers[role].onPeerGone(reason));
  }
}

class FakeWriter implements TransferWriter {
  writeMode = "stream" as const;

  chunks: Uint8Array[] = [];

  prepare = vi.fn(async (metadata: { name: string }) => metadata.name);

  writeChunk = vi.fn(async (chunk: Uint8Array) => {
    this.chunks.push(chunk.slice());
  });

  finalize = vi.fn(async () => 0);

  abort = vi.fn(async () => {});

  get content(): Uint8Array {
    return new Uint8Array(Buffer.concat(this.chunks));
  }
}

const compressionAdapter: CompressionAdapter = {
  isSupported: () => true,
  deflate: (chunk) => deflateSync(chunk),
  inflate: (chunk) => inflateSync(chunk),
};

function createStore() {
  const state: Partial<TransferState> = {};
  const adapter: TransferStoreAdapter = {
    update: (changes) => Object.assign(state, changes),
    resetTransfer: () =>
      Object.assign(state, { transferStatus: "idle", error: null, sizeReceived: 0 }),
    detach: vi.fn(),
  };
  return { state, adapter };
}

/** Content that differs between chunks and between files, but compresses well. */
function createFile(size: number, seed = 1, type = "text/plain"): File {
  const content = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) {
    content[index] = Math.floor(index / 1000) * seed + seed;
  }
  return new File([content], `file-${seed}.txt`, { type });
}

async function contentOf(file: File): Promise<Uint8Array> {
  return new Uint8Array(await file.arrayBuffer());
}

function setup() {
  const network = new FakeNetwork();
  const sender = createStore();
  const receiver = createStore();
  const writers: FakeWriter[] = [];
  const createWriter = vi.fn(() => {
    const writer = new FakeWriter();
    writers.push(writer);
    return writer;
  });
  const senderSession = new SenderSession(sender.adapter, {
    createPeerLink: network.createLink,
    compressionAdapter,
  });
  const receiverSession = new ReceiverSession(receiver.adapter, {
    createPeerLink: network.createLink,
    createFallbackWriter: createWriter,
    compressionAdapter,
  });
  network.connect();

  return {
    network,
    sender: sender.state,
    receiver: receiver.state,
    senderSession,
    receiverSession,
    writers,
    createWriter,
    async offer(file: File) {
      senderSession.sendFile(file);
      await vi.waitFor(() => {
        expect(receiver.state).toMatchObject({
          transferStatus: "awaiting-save",
          metadata: { name: file.name },
        });
      });
    },
    async expectCompleted(file: File) {
      await vi.waitFor(
        () => {
          expect(receiver.state.transferStatus).toBe("completed");
          expect(sender.state.transferStatus).toBe("completed");
        },
        { timeout: 5000 }
      );
      expect(sender.state).toMatchObject({ error: null, sizeReceived: file.size });
      const saved = writers[writers.length - 1]!.content;
      expect(Buffer.compare(saved, await contentOf(file))).toBe(0);
    },
  };
}

const MANY_CHUNKS = DEFAULT_CHUNK_SIZE * 128 + 5;

const capturedEvents = () =>
  vi.mocked(posthog.capture).mock.calls.map(([event]) => event);

describe("file transfer", () => {
  beforeEach(() => {
    vi.mocked(posthog.capture).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends any number of files over the same connection", async () => {
    const context = setup();
    for (const [index, size] of [MANY_CHUNKS, 0, 1, MANY_CHUNKS].entries()) {
      const file = createFile(size, index + 1);
      await context.offer(file);
      await context.receiverSession.prepareDownload();
      await context.expectCompleted(file);
    }
    expect(capturedEvents()).toEqual(Array(4).fill("transfer_success"));
  });

  it("sends files that are already compressed as they are", async () => {
    const context = setup();
    const file = createFile(DEFAULT_CHUNK_SIZE * 3, 1, "image/png");
    await context.offer(file);
    expect(context.receiver.metadata?.compressionMode).toBe("none");
    await context.receiverSession.prepareDownload();
    await context.expectCompleted(file);
  });

  it("does not get ahead of what the receiver has saved", async () => {
    const context = setup();
    const file = createFile(DEFAULT_CHUNK_SIZE * (MAX_UNSAVED_CHUNKS + 40));
    await context.offer(file);
    let resumeWriting = () => {};
    context.createWriter.mockImplementationOnce(() => {
      const writer = new FakeWriter();
      const paused = new Promise<void>((resolve) => {
        resumeWriting = resolve;
      });
      const { writeChunk } = writer;
      writer.writeChunk = vi.fn(async (chunk) => {
        await paused;
        await writeChunk(chunk);
      });
      context.writers.push(writer);
      return writer;
    });

    await context.receiverSession.prepareDownload();
    await vi.waitFor(() => {
      expect(context.sender.sizeReceived).toBe(
        DEFAULT_CHUNK_SIZE * MAX_UNSAVED_CHUNKS
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(context.network.sentFrames).toBe(MAX_UNSAVED_CHUNKS);

    resumeWriting();
    await context.expectCompleted(file);
  });

  it("sends chunks again that were on a channel when it broke", async () => {
    const context = setup();
    const file = createFile(MANY_CHUNKS);
    await context.offer(file);
    let frames = 0;
    context.network.loses = (data) => {
      frames += typeof data === "string" ? 0 : 1;
      return typeof data !== "string" && frames % 5 === 0;
    };
    await context.receiverSession.prepareDownload();
    await vi.waitFor(() => expect(frames).toBeGreaterThan(20));

    context.network.loses = () => false;
    context.network.breakChannels(3);
    context.network.breakChannels(1);
    context.network.connect();
    await context.expectCompleted(file);
  });

  it("does not save chunks twice whose acknowledgements got lost", async () => {
    const context = setup();
    const file = createFile(MANY_CHUNKS);
    await context.offer(file);
    let lostAcknowledgements = 0;
    context.network.loses = (data) => {
      const isLost =
        lostAcknowledgements < 20 && String(data).includes("chunk-ack");
      lostAcknowledgements += isLost ? 1 : 0;
      return isLost;
    };
    await context.receiverSession.prepareDownload();
    await vi.waitFor(() => expect(lostAcknowledgements).toBe(20), {
      interval: 1,
    });

    context.network.breakChannels();
    context.network.connect();
    await context.expectCompleted(file);
  });

  it("limits how much is on its way at a time", async () => {
    const context = setup();
    const { network } = context;
    const file = createFile(MANY_CHUNKS, 1, "image/png");
    await context.offer(file);
    network.delayMs = 100;
    await context.receiverSession.prepareDownload();
    for (const expectedFrames of [
      DEFAULT_PEER_CONNECTION_COUNT,
      DEFAULT_PEER_CONNECTION_COUNT * (1 + CHUNKS_IN_FLIGHT_PER_CONNECTION),
    ]) {
      await vi.waitFor(() => expect(network.sentFrames).toBe(expectedFrames));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(network.sentFrames).toBe(expectedFrames);
    }
    await context.expectCompleted(file);
  });

  it("uses fewer connections while the network is slow", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const context = setup();
    const { network } = context;
    const file = createFile(DEFAULT_CHUNK_SIZE * 160, 1, "image/png");
    await context.offer(file);
    const connectionsAfter: number[] = [];
    let arrivedChunks = 0;
    network.onDelivery = (data) => {
      if (String(data).includes("chunk-ack")) {
        connectionsAfter[arrivedChunks] = network.connectionsInUse;
        arrivedChunks += 1;
        const isFast = arrivedChunks > 40 && arrivedChunks <= 90;
        vi.advanceTimersByTime(isFast ? 1 : 500);
      }
    };
    await context.receiverSession.prepareDownload();
    await context.expectCompleted(file);

    expect([0, 40, 90, 159].map((count) => connectionsAfter[count])).toEqual([
      DEFAULT_PEER_CONNECTION_COUNT,
      MIN_CONNECTIONS_IN_USE,
      DEFAULT_PEER_CONNECTION_COUNT,
      MIN_CONNECTIONS_IN_USE,
    ]);
  });

  it.each([
    ["image/png", DEFAULT_PEER_CONNECTION_COUNT],
    ["text/plain", MIN_CONNECTIONS_IN_USE],
  ])(
    "judges the network by what is left after compressing %s",
    async (type, expectedConnections) => {
      vi.useFakeTimers({ toFake: ["performance"] });
      const context = setup();
      const { network } = context;
      const file = createFile(MANY_CHUNKS, 1, type);
      await context.offer(file);
      network.onDelivery = (data) => {
        vi.advanceTimersByTime(String(data).includes("chunk-ack") ? 100 : 0);
      };
      await context.receiverSession.prepareDownload();
      await context.expectCompleted(file);
      expect(network.connectionsInUse).toBe(expectedConnections);
    }
  );

  it("sends chunks again over other channels when one gets stuck", async () => {
    const context = setup();
    const file = createFile(MANY_CHUNKS);
    await context.offer(file);
    context.network.channels[0]!.isStuck = true;
    await context.receiverSession.prepareDownload();
    await context.expectCompleted(file);
    expect(context.network.sentFrames).toBe(129 + 1);
  });

  it("does not mistake a slow network for a stuck channel", async () => {
    const context = setup();
    const file = createFile(DEFAULT_CHUNK_SIZE * 60);
    await context.offer(file);
    context.network.delayMs = 450;
    await context.receiverSession.prepareDownload();
    await context.expectCompleted(file);
    expect(context.network.sentFrames).toBe(60);
  });

  it("carries on after losing the connection again and again", async () => {
    const context = setup();
    const file = createFile(MANY_CHUNKS);
    await context.offer(file);
    await context.receiverSession.prepareDownload();
    for (let count = 1; count <= 5; count += 1) {
      await vi.waitFor(() => {
        expect(context.sender.sizeReceived).toBeGreaterThan(
          DEFAULT_CHUNK_SIZE * 10 * count
        );
      }, { interval: 1 });
      context.network.breakChannels();
      await new Promise((resolve) => setTimeout(resolve, 5));
      context.network.connect();
    }
    await context.expectCompleted(file);
  });

  it.each<TransferMessage["type"]>(["file-offer", "file-accept", "file-complete"])(
    "repeats a lost %s when the connection is back",
    async (type) => {
      const context = setup();
      const file = createFile(DEFAULT_CHUNK_SIZE * 3);
      let losses = 0;
      context.network.loses = (data) => {
        const isLost = losses === 0 && String(data).includes(type);
        losses += isLost ? 1 : 0;
        return isLost;
      };
      const reconnectOnceLost = async () => {
        await vi.waitFor(() => expect(losses).toBe(1));
        context.network.breakChannels();
        context.network.connect();
      };

      const reconnected = reconnectOnceLost();
      await context.offer(file);
      await context.receiverSession.prepareDownload();
      await reconnected;
      await context.expectCompleted(file);
      expect(context.writers).toHaveLength(1);
    }
  );

  it("gives the receiver all the time it needs", async () => {
    const context = setup();
    const file = createFile(10);
    await context.offer(file);
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    vi.useRealTimers();
    expect(context.sender.transferStatus).toBe("awaiting-receiver");

    await context.receiverSession.prepareDownload();
    await context.expectCompleted(file);
  });

  it("lets the user try again after closing the save dialog", async () => {
    const context = setup();
    const file = createFile(10);
    await context.offer(file);
    context.createWriter.mockImplementationOnce(() => {
      const writer = new FakeWriter();
      writer.prepare.mockRejectedValue(
        Object.assign(new Error(), { name: "AbortError" })
      );
      return writer;
    });

    await context.receiverSession.prepareDownload();
    expect(context.receiver).toMatchObject({
      transferStatus: "awaiting-save",
      error: "Save selection was cancelled.",
    });
    expect(context.sender.transferStatus).toBe("awaiting-receiver");

    await context.receiverSession.prepareDownload();
    await context.expectCompleted(file);
    expect(context.receiver.error).toBeNull();
    expect(capturedEvents()).toEqual(["transfer_success"]);
  });

  it("asks for one destination at a time", async () => {
    const context = setup();
    const file = createFile(10);
    await context.offer(file);
    await Promise.all([
      context.receiverSession.prepareDownload(),
      context.receiverSession.prepareDownload(),
    ]);
    await context.receiverSession.prepareDownload();
    expect(context.createWriter).toHaveBeenCalledTimes(1);
    await context.expectCompleted(file);
  });

  it("replaces a file that was not accepted yet", async () => {
    const context = setup();
    const first = createFile(10, 1);
    const second = createFile(20, 2);
    await context.offer(first);
    context.senderSession.sendFile(first);

    let choose = (_name: string) => {};
    context.createWriter.mockImplementationOnce(() => {
      const writer = new FakeWriter();
      writer.prepare.mockReturnValue(
        new Promise((resolve) => {
          choose = resolve;
        })
      );
      context.writers.push(writer);
      return writer;
    });
    const choosing = context.receiverSession.prepareDownload();
    await context.offer(second);
    choose("file-1.txt");
    await choosing;
    expect(context.writers[0]?.abort).toHaveBeenCalled();
    expect(context.receiver.transferStatus).toBe("awaiting-save");

    await context.receiverSession.prepareDownload();
    await context.expectCompleted(second);
  });

  it("tells both sides when the file cannot be read, and stays usable", async () => {
    const context = setup();
    const unreadable = createFile(10, 1);
    vi.spyOn(unreadable, "slice").mockReturnValue({
      arrayBuffer: () => Promise.reject(new DOMException("", "NotReadableError")),
    } as Blob);
    await context.offer(unreadable);
    await context.receiverSession.prepareDownload();

    await vi.waitFor(() => {
      expect(context.sender.error).toMatch(/^The file could not be read/);
      expect(context.receiver.error).toMatch(
        /^The sender stopped the transfer: The file could not be read/
      );
    });
    expect(context.writers[0]?.abort).toHaveBeenCalled();
    expect(capturedEvents()).toEqual(["transfer_failure", "transfer_failure"]);

    const next = createFile(10, 2);
    await context.offer(next);
    await context.receiverSession.prepareDownload();
    await context.expectCompleted(next);
  });

  it("tells both sides when the file cannot be saved, and stays usable", async () => {
    const context = setup();
    await context.offer(createFile(MANY_CHUNKS, 1));
    context.createWriter.mockImplementationOnce(() => {
      const writer = new FakeWriter();
      writer.writeChunk.mockRejectedValue(new Error("The disk is full."));
      return writer;
    });
    await context.receiverSession.prepareDownload();

    await vi.waitFor(() => {
      expect(context.receiver.error).toBe("The disk is full.");
      expect(context.sender.error).toBe(
        "The receiver stopped the transfer: The disk is full."
      );
    });

    const next = createFile(MANY_CHUNKS, 2);
    await context.offer(next);
    await context.receiverSession.prepareDownload();
    await context.expectCompleted(next);
  });

  it("does not take back a success when the other side leaves", async () => {
    const context = setup();
    const file = createFile(10);
    await context.offer(file);
    await context.receiverSession.prepareDownload();
    await context.expectCompleted(file);

    context.network.peerGone("left", "sender", "receiver");
    expect(context.sender).toMatchObject({ transferStatus: "completed", error: null });
    expect(context.receiver).toMatchObject({ transferStatus: "completed", error: null });
    expect(capturedEvents()).toEqual(["transfer_success"]);
  });

  it("finishes saving a file that arrived before the sender left", async () => {
    const context = setup();
    const file = createFile(DEFAULT_CHUNK_SIZE * 3);
    await context.offer(file);
    let finish = () => {};
    context.createWriter.mockImplementationOnce(() => {
      const writer = new FakeWriter();
      writer.finalize.mockReturnValue(
        new Promise((resolve) => {
          finish = () => resolve(0);
        })
      );
      context.writers.push(writer);
      return writer;
    });
    await context.receiverSession.prepareDownload();
    await vi.waitFor(() => {
      expect(context.receiver.transferStatus).toBe("finalizing-write");
    });

    context.network.peerGone("left", "receiver");
    finish();
    await vi.waitFor(() => {
      expect(context.receiver).toMatchObject({
        transferStatus: "completed",
        error: null,
      });
    });
  });

  it.each([
    ["left", "Receiver left the room.", "Sender left the room."],
    ["lost", /^The connection to the receiver was lost/, /^The connection to the sender was lost/],
  ] as const)(
    "fails a transfer that loses its other side (%s)",
    async (reason, senderError, receiverError) => {
      const context = setup();
      await context.offer(createFile(MANY_CHUNKS));
      await context.receiverSession.prepareDownload();
      await vi.waitFor(() => {
        expect(context.sender.sizeReceived).toBeGreaterThan(0);
      }, { interval: 1 });

      context.network.peerGone(reason, "sender", "receiver");
      expect(context.sender.transferStatus).toBe("failed");
      expect(context.sender.error).toMatch(senderError);
      expect(context.receiver.transferStatus).toBe("failed");
      expect(context.receiver.error).toMatch(receiverError);
      expect(context.writers[0]?.abort).toHaveBeenCalled();
    }
  );

  it("cleans up if the sender leaves while the save dialog is open", async () => {
    const context = setup();
    await context.offer(createFile(10));
    let choose = () => {};
    context.createWriter.mockImplementationOnce(() => {
      const writer = new FakeWriter();
      writer.prepare.mockReturnValue(
        new Promise((resolve) => {
          choose = () => resolve("file-1.txt");
        })
      );
      context.writers.push(writer);
      return writer;
    });
    const choosing = context.receiverSession.prepareDownload();
    context.network.peerGone("left", "receiver");
    choose();
    await choosing;

    expect(context.writers[0]?.abort).toHaveBeenCalled();
    expect(context.receiver).toMatchObject({
      transferStatus: "failed",
      error: "Sender left the room.",
    });
  });

  it("explains why a room cannot be joined", () => {
    const context = setup();
    context.network.handlers.receiver.onJoinRejected("sender-not-found");
    expect(context.receiver).toMatchObject({
      transferStatus: "failed",
      error: "Share code not found or already expired.",
    });
  });
});
