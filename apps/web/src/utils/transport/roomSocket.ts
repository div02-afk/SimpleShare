import type {
  ClientToServerEvents,
  JoinRoomPayload,
  ServerToClientEvents,
} from "./types";

const RETRY_BASE_DELAY_MS = 1000;
const RETRY_MAX_DELAY_MS = 5000;

export interface RoomSocketEvents extends ServerToClientEvents {
  connect: () => void;
  pong: () => void;
}

type Handler = (payload?: unknown) => void;

export interface RoomSocketLike {
  readonly connected: boolean;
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
  off<K extends keyof RoomSocketEvents>(
    event: K,
    handler: RoomSocketEvents[K]
  ): void;
  disconnect(): void;
}

/**
 * WebSocket connection to a single signaling room.
 *
 * Keeps retrying until the first connection succeeds, holding any events
 * emitted in the meantime. Once connected, losing the connection is final:
 * sessions treat it as a failed transfer and start over with a new socket.
 */
export class RoomSocket implements RoomSocketLike {
  private readonly handlers = new Map<string, Set<Handler>>();

  private webSocket: WebSocket | null = null;

  private retryTimeout: ReturnType<typeof setTimeout> | null = null;

  private outbox: string[] = [];

  constructor(
    private readonly serverAddress: string,
    private readonly createWebSocket: (url: string) => WebSocket = (url) =>
      new WebSocket(url)
  ) {}

  get connected(): boolean {
    return this.webSocket?.readyState === WebSocket.OPEN;
  }

  join({ room, role }: JoinRoomPayload): void {
    const url = new URL(
      `/rooms/${encodeURIComponent(room)}`,
      this.serverAddress
    );
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("role", role);
    this.open(url.href);
  }

  emit<K extends keyof ClientToServerEvents>(
    event: K,
    ...[payload]: Parameters<ClientToServerEvents[K]>
  ): void {
    const message = JSON.stringify({ event, payload });
    if (this.connected) {
      this.webSocket?.send(message);
    } else {
      this.outbox.push(message);
    }
  }

  ping(): void {
    if (this.connected) {
      this.webSocket?.send("ping");
    }
  }

  on<K extends keyof RoomSocketEvents>(
    event: K,
    handler: RoomSocketEvents[K]
  ): void {
    const handlers = this.handlers.get(event) ?? new Set();
    handlers.add(handler as Handler);
    this.handlers.set(event, handlers);
  }

  off<K extends keyof RoomSocketEvents>(
    event: K,
    handler: RoomSocketEvents[K]
  ): void {
    this.handlers.get(event)?.delete(handler as Handler);
  }

  disconnect(): void {
    if (this.retryTimeout != null) {
      clearTimeout(this.retryTimeout);
      this.retryTimeout = null;
    }

    const webSocket = this.webSocket;
    this.webSocket = null;
    this.outbox = [];
    webSocket?.close();
  }

  private open(url: string, attempt = 1): void {
    const webSocket = this.createWebSocket(url);
    let wasConnected = false;
    this.webSocket = webSocket;

    webSocket.onopen = () => {
      if (this.webSocket !== webSocket) {
        return;
      }

      wasConnected = true;
      this.outbox.splice(0).forEach((message) => webSocket.send(message));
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

      if (wasConnected) {
        this.dispatch("disconnect");
        return;
      }

      this.retryTimeout = setTimeout(() => {
        this.open(url, attempt + 1);
      }, Math.min(RETRY_BASE_DELAY_MS * attempt, RETRY_MAX_DELAY_MS));
    };
  }

  private dispatch(event: string, payload?: unknown): void {
    [...(this.handlers.get(event) ?? [])].forEach((handler) => {
      handler(payload);
    });
  }
}

export default RoomSocket;
