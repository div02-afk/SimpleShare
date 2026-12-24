import type { SignalingStatus } from "../../types/transfer";
import serverAddress from "../serverLink";
import { RoomSocket, type RoomSocketLike } from "./roomSocket";
import type {
  ClientToServerEvents,
  JoinRoomPayload,
  ServerToClientEvents,
  SignalingClientLike,
} from "./types";

type FetchImplementation = typeof fetch;

const HEARTBEAT_INTERVAL_MS = 5000;
const HEARTBEAT_TIMEOUT_MS = 15000;

export interface SignalingClientOptions {
  socketFactory?: () => RoomSocketLike;
  fetchImplementation?: FetchImplementation;
  now?: () => number;
}

export class SignalingClient implements SignalingClientLike {
  private readonly socket: RoomSocketLike;

  private readonly fetchImplementation: FetchImplementation;

  private readonly now: () => number;

  private statusHandler: (status: SignalingStatus) => void = () => {};

  private latencyHandler: (latencyMs: number | null) => void = () => {};

  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;

  /** Send times of heartbeats still waiting for a reply, oldest first. */
  private pendingHeartbeats: number[] = [];

  constructor(options: SignalingClientOptions = {}) {
    this.socket = (options.socketFactory ?? (() => new RoomSocket(serverAddress)))();
    this.fetchImplementation =
      options.fetchImplementation ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? (() => Date.now());

    this.socket.on("connect", () => {
      this.statusHandler("connected");
      this.startHeartbeat();
    });
    this.socket.on("disconnect", () => {
      this.stopHeartbeat();
      this.latencyHandler(null);
      this.statusHandler("degraded");
    });
    this.socket.on("pong", () => {
      const sentAt = this.pendingHeartbeats.shift();
      if (sentAt != null) {
        this.latencyHandler(Math.max(0, this.now() - sentAt));
      }
    });
  }

  async fetchRoomId(): Promise<string> {
    return (await this.request("/random")).text();
  }

  async fetchIceServers(): Promise<RTCIceServer[]> {
    return (await (await this.request("/ice-servers")).json()) as RTCIceServer[];
  }

  joinRoom(payload: JoinRoomPayload): void {
    this.socket.join(payload);
  }

  rejoinRoom(delayMs: number): void {
    this.socket.reconnect(delayMs);
  }

  emit<K extends keyof ClientToServerEvents>(
    event: K,
    ...args: Parameters<ClientToServerEvents[K]>
  ): void {
    this.socket.emit(event, ...args);
  }

  on<K extends keyof ServerToClientEvents>(
    event: K,
    handler: ServerToClientEvents[K]
  ): void {
    this.socket.on(event, handler as never);
  }

  onStatusChange(handler: (status: SignalingStatus) => void): void {
    this.statusHandler = handler;
  }

  onLatencyChange(handler: (latencyMs: number | null) => void): void {
    this.latencyHandler = handler;
  }

  dispose(): void {
    this.socket.disconnect();
    this.stopHeartbeat();
    this.statusHandler("disconnected");
  }

  private async request(path: string): Promise<Response> {
    const url = `${serverAddress}${path}`;
    let response: Response;

    try {
      response = await this.fetchImplementation(url);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown network error.";
      throw new Error(
        `Unable to reach the signaling server at ${url}: ${message}`
      );
    }

    if (!response.ok) {
      throw new Error(
        `The signaling server at ${url} responded with status ${response.status}.`
      );
    }

    return response;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.sendHeartbeat();
    this.heartbeatInterval = setInterval(() => {
      this.sendHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    this.pendingHeartbeats = [];
    if (this.heartbeatInterval !== null) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  private sendHeartbeat(): void {
    const oldestPending = this.pendingHeartbeats[0];
    if (
      oldestPending != null &&
      this.now() - oldestPending >= HEARTBEAT_TIMEOUT_MS
    ) {
      // The connection died without the browser noticing.
      this.socket.reconnect(0);
      return;
    }

    this.pendingHeartbeats.push(this.now());
    this.socket.ping();
  }
}

export default SignalingClient;
