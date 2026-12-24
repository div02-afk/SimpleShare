import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

type TransportRole = "sender" | "receiver";
type JoinRejectedReason = "sender-not-found" | "duplicate-role";

interface Participant {
  room: string;
  role: TransportRole;
  joinedAt: number;
  hasLeft: boolean;
}

/** Events a participant may send. Each is forwarded unchanged to the other peer. */
const RELAYED_EVENTS: ReadonlySet<unknown> = new Set([
  "offer",
  "answer",
  "ice-candidate",
  "metadata",
  "receiver-ready",
  "receiver-error",
  "receiver-finalizing",
  "transfer-complete",
  "received",
  "peer-transport-state",
]);

/**
 * How long a participant can go without a heartbeat before its slot is freed.
 * Clients ping every 5s, but browsers throttle timers in background tabs to
 * once a minute, so this has to stay above 60s.
 */
export const STALE_AFTER_MS = 90_000;

/**
 * One instance per room code, holding at most one sender and one receiver.
 *
 * Sockets use the hibernation API, so an idle room is evicted from memory (and
 * stops being billed) while its connections stay open. Instance fields do not
 * survive that, so all state lives in the sockets' attachments.
 */
export class SignalingRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered by the runtime, so heartbeats never wake a hibernating room.
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong")
    );
  }

  /** Expects the `room` and `role` parameters to be validated by the Worker. */
  override async fetch(request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    const room = searchParams.get("room") as string;
    const role = searchParams.get("role") as TransportRole;
    const { 0: client, 1: server } = new WebSocketPair();

    this.releaseStaleParticipants();
    const rejection = this.getJoinRejection(role);
    this.ctx.acceptWebSocket(server);

    if (rejection) {
      // Without an attachment the socket is not a participant: it can read the
      // reason and hang up, but it cannot relay anything.
      send(server, "join-rejected", { room, reason: rejection });
      return new Response(null, { status: 101, webSocket: client });
    }

    server.serializeAttachment({
      room,
      role,
      joinedAt: Date.now(),
      hasLeft: false,
    } satisfies Participant);

    const peer = this.findParticipant(otherRole(role));
    if (peer) {
      send(peer, "room-ready", { room });
      send(server, "room-ready", { room });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer
  ): void {
    const participant = getParticipant(socket);
    if (!participant || typeof message !== "string") {
      return;
    }

    if (RELAYED_EVENTS.has(parseEventName(message))) {
      this.findParticipant(otherRole(participant.role))?.send(message);
    }
  }

  override webSocketClose(socket: WebSocket): void {
    this.release(socket);
    socket.close();
  }

  override webSocketError(socket: WebSocket): void {
    this.release(socket);
  }

  private getJoinRejection(role: TransportRole): JoinRejectedReason | null {
    if (role === "receiver" && !this.findParticipant("sender")) {
      return "sender-not-found";
    }

    return this.findParticipant(role) ? "duplicate-role" : null;
  }

  private findParticipant(role: TransportRole): WebSocket | undefined {
    return this.ctx
      .getWebSockets()
      .find(
        (socket) =>
          socket.readyState === WebSocket.OPEN &&
          getParticipant(socket)?.role === role
      );
  }

  /** Frees the slots of peers that vanished without closing their socket. */
  private releaseStaleParticipants(): void {
    for (const socket of this.ctx.getWebSockets()) {
      const participant = getParticipant(socket);
      if (!participant) {
        continue;
      }

      const lastSeenAt =
        this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ??
        participant.joinedAt;
      if (Date.now() - lastSeenAt > STALE_AFTER_MS) {
        this.release(socket);
        socket.close(1001, "Heartbeat timed out");
      }
    }
  }

  private release(socket: WebSocket): void {
    const participant = getParticipant(socket);
    if (!participant) {
      return;
    }

    const { room, role } = participant;
    socket.serializeAttachment({
      ...participant,
      hasLeft: true,
    } satisfies Participant);

    const peer = this.findParticipant(otherRole(role));
    if (peer) {
      send(peer, "peer-left", { room, role });
    }
  }
}

function getParticipant(socket: WebSocket): Participant | null {
  const participant = socket.deserializeAttachment() as Participant | null;
  return participant && !participant.hasLeft ? participant : null;
}

function otherRole(role: TransportRole): TransportRole {
  return role === "sender" ? "receiver" : "sender";
}

function send(socket: WebSocket, event: string, payload: unknown): void {
  socket.send(JSON.stringify({ event, payload }));
}

function parseEventName(message: string): unknown {
  try {
    return (JSON.parse(message) as { event?: unknown } | null)?.event;
  } catch {
    return undefined;
  }
}
