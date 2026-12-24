import type { SignalingRoom } from "./room";

export interface Env {
  SIGNALING_ROOM: DurableObjectNamespace<SignalingRoom>;
  TURN_KEY_ID: string;
  TURN_KEY_API_TOKEN: string;
}
