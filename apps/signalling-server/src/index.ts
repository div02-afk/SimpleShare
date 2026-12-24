import type { Env } from "./env";
import { getIceServers } from "./ice";

export { SignalingRoom } from "./room";

const RESPONSE_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "no-store",
};

const ROOM_PATH = /^\/rooms\/([a-z0-9]{4})$/;
const PEER_ID = /^[a-z0-9-]{16,64}$/;

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    const room = ROOM_PATH.exec(url.pathname)?.[1];
    if (room) {
      return connectToRoom(request, env, room, url);
    }

    if (request.method !== "GET") {
      return new Response("Not found", { status: 404 });
    }

    switch (url.pathname) {
      case "/random":
        return new Response(createRoomCode(), { headers: RESPONSE_HEADERS });

      case "/ice-servers":
        try {
          return Response.json(await getIceServers(env), {
            headers: RESPONSE_HEADERS,
          });
        } catch (error) {
          console.error("Error fetching ICE servers:", error);
          return Response.json(
            { error: "Failed to fetch ICE servers" },
            { status: 500, headers: RESPONSE_HEADERS }
          );
        }

      case "/healthz":
        return Response.json(
          { status: "ok", timestamp: new Date().toISOString() },
          { headers: RESPONSE_HEADERS }
        );

      default:
        return new Response("Not found", { status: 404 });
    }
  },
} satisfies ExportedHandler<Env>;

function connectToRoom(
  request: Request,
  env: Env,
  room: string,
  url: URL
): Promise<Response> | Response {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Expected a WebSocket upgrade", { status: 426 });
  }

  const role = url.searchParams.get("role");
  if (role !== "sender" && role !== "receiver") {
    return new Response("role must be sender or receiver", { status: 400 });
  }

  const peerId = url.searchParams.get("peer");
  if (peerId !== null && !PEER_ID.test(peerId)) {
    return new Response("peer is not a valid ID", { status: 400 });
  }

  url.searchParams.set("room", room);
  return env.SIGNALING_ROOM.getByName(room).fetch(new Request(url, request));
}

function createRoomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(2));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
