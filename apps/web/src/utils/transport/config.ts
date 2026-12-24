export const DEFAULT_CHUNK_SIZE = 1024 * 128;
export const DEFAULT_PEER_CONNECTION_COUNT = 12;
export const DEFAULT_DATA_CHANNELS_PER_CONNECTION = 10;
export const DATA_CHANNEL_HIGH_WATER_MARK = 512 * 1024;
export const DATA_CHANNEL_LOW_WATER_MARK = 256 * 1024;

/**
 * How many chunks may be on their way at once. The receiver acknowledges a
 * chunk when it is saved, so this also limits how much it holds in memory.
 */
export const MAX_UNACKNOWLEDGED_CHUNKS = 64;

/** How long a dropped connection gets to recover before it is replaced. */
export const MESH_REPLACE_DELAY_MS = 3000;
/** How long a new connection gets to open before another one is tried. */
export const MESH_ATTEMPT_TIMEOUT_MS = 20_000;
/** How long to keep trying to reach the peer before giving up on it. */
export const PEER_TIMEOUT_MS = 60_000;
/** How long to wait before asking again for a room the peer will return to. */
export const REJOIN_DELAY_MS = 3000;
