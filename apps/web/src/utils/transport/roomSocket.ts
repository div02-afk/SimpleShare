import type {
  ClientToServerEvents,
  JoinRoomPayload,
  ServerToClientEvents,
} from "./types";

const RETRY_BASE_DELAY_MS = 1000;
const RETRY_MAX_DELAY_MS = 5000;

/** Tells the server that this client intends to come back. */
const RECONNECT_CLOSE_CODE = 4000;

export interface RoomSocketEvents extends ServerToClientEvents {
  connect: () => void;
  disconnect: () => void;
  pong: () => void;
}

type Handler = (payload?: unknown) => void;

export interface RoomSocketLike {
  join(payload: JoinRoomPayload): void;
  emit<K extends keyof ClientToServerEvents>(
    event: K,
    ...args: Parameters<ClientToServerEvents[K]>
  ): void;
  ping(): void;
  on<K extends keyof RoomSocketEvents>(
    event: K,
    handler: RoomSocketEvents[K]
  ): void;
  reconnect(delayMs: number): void;
  disconnect(): void;
}

/**
 * WebSocket connection to a single signaling room. It is kept up until
 * `disconnect` is called, rejoining the room whenever the connection drops.
 *
 * Events emitted in the meantime are dropped: by the time the connection is
 * back, the peers have to negotiate again anyway.
 */
export class RoomSocket implements RoomSocketLike {
  private readonly handlers = new Map<string, Set<Handler>>();

  /** Lets the server recognize this client when it reconnects. */
  private readonly peerId = createPeerId();

  private url: string | null = null;

  private webSocket: WebSocket | null = null;

  private isConnected = false;

  private failedAttempts = 0;

  private retryTimeout: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly serverAddress: string,
    private readonly createWebSocket: (url: string) => WebSocket = (url) =>
      new WebSocket(url)
  ) {}

  join({ room, role }: JoinRoomPayload): void {
    const url = new URL(
      `/rooms/${encodeURIComponent(room)}`,
      this.serverAddress
    );
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("role", role);
    url.searchParams.set("peer", this.peerId);
    this.url = url.href;
    this.open();
  }

  emit<K extends keyof ClientToServerEvents>(
    event: K,
    ...[payload]: Parameters<ClientToServerEvents[K]>
  ): void {
    this.send(JSON.stringify({ event, payload }));
  }

  ping(): void {
    this.send("ping");
  }

  on<K extends keyof RoomSocketEvents>(
    event: K,
    handler: RoomSocketEvents[K]
  ): void {
    const handlers = this.handlers.get(event) ?? new Set();
    handlers.add(handler as Handler);
    this.handlers.set(event, handlers);
  }

  reconnect(delayMs: number): void {
    this.closeWebSocket(RECONNECT_CLOSE_CODE);
    this.openAfter(delayMs);
  }

  disconnect(): void {
    this.closeWebSocket();
    this.url = null;
  }

  private open(): void {
    if (this.url === null) {
      return;
    }

    const webSocket = this.createWebSocket(this.url);
    this.webSocket = webSocket;

    webSocket.onopen = () => {
      if (this.webSocket !== webSocket) {
        return;
      }

      this.isConnected = true;
      this.failedAttempts = 0;
      this.dispatch("connect");
    };

    webSocket.onmessage = ({ data }: MessageEvent<string>) => {
      if (this.webSocket !== webSocket) {
        return;
      }

      if (data === "pong") {
        this.dispatch("pong");
        return;
      }

      const { event, payload } = JSON.parse(data) as {
        event: string;
        payload: unknown;
      };
      this.dispatch(event, payload);
    };

    webSocket.onclose = () => {
      if (this.webSocket !== webSocket) {
        return;
      }

      this.closeWebSocket();
      this.failedAttempts += 1;
      this.openAfter(
        Math.min(RETRY_BASE_DELAY_MS * this.failedAttempts, RETRY_MAX_DELAY_MS)
      );
    };
  }

  private openAfter(delayMs: number): void {
    this.retryTimeout = setTimeout(() => {
      this.retryTimeout = null;
      this.open();
    }, delayMs);
  }

  private closeWebSocket(code?: number): void {
    if (this.retryTimeout !== null) {
      clearTimeout(this.retryTimeout);
      this.retryTimeout = null;
    }

    const { webSocket, isConnected } = this;
    this.webSocket = null;
    this.isConnected = false;
    webSocket?.close(code);
    if (isConnected) {
      this.dispatch("disconnect");
    }
  }

  private send(message: string): void {
    if (this.isConnected) {
      this.webSocket?.send(message);
    }
  }

  private dispatch(event: string, payload?: unknown): void {
    [...(this.handlers.get(event) ?? [])].forEach((handler) => {
      handler(payload);
    });
  }
}

/** Like `crypto.randomUUID`, which only exists on pages served over HTTPS. */
function createPeerId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

export default RoomSocket;
