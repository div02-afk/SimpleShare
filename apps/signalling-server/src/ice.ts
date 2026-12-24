import type { Env } from "./env";

/** Requests short-lived STUN/TURN credentials from Cloudflare Realtime. */
export async function getIceServers(env: Env): Promise<unknown[]> {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) {
    throw new Error("TURN_KEY_ID and TURN_KEY_API_TOKEN must be configured.");
  }

  const response = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
    {
      headers: {
        Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      body: JSON.stringify({ ttl: 86400 }),
    }
  );

  if (!response.ok) {
    throw new Error(
      `Failed to fetch ICE servers: ${response.status} ${response.statusText}`
    );
  }

  const data = await response.json<{ iceServers: unknown[] }>();
  return data.iceServers;
}
