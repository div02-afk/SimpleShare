export const DEFAULT_CHUNK_SIZE = 1024 * 128;
/**
 * Browsers only raise the speed of a connection slowly, and lower it whenever
 * a packet is lost. The longer the distance, the more connections it takes to
 * use all of the available bandwidth.
 */
export const DEFAULT_PEER_CONNECTION_COUNT = 24;
/** Channels of the same connection share its speed, so more do not help. */
export const DEFAULT_DATA_CHANNELS_PER_CONNECTION = 1;
/**
 * How much may be waiting on a connection for it to be given another chunk.
 * Low, because a chunk is stuck with the connection it was given to.
 */
export const DATA_CHANNEL_HIGH_WATER_MARK = 128 * 1024;
export const DATA_CHANNEL_LOW_WATER_MARK = 128 * 1024;

/**
 * How many chunks may be on their way at a time, for each connection in use.
 * More can overflow the queues of the network, and a connection that loses
 * many packets at once may crawl along for minutes. With less than two, on the
 * other hand, the connections never get up to speed.
 */
export const CHUNKS_IN_FLIGHT_PER_CONNECTION = 2;

/**
 * On a slow network, many connections only get in each other's way, up to the
 * point where some of them break. So apart from a minimum, a connection is
 * only used for every BYTES_PER_CONNECTION that arrived recently.
 *
 * A transfer still starts with all of them. On a fast network, fewer would
 * lose more packets each when they first reach its limit.
 */
export const MIN_CONNECTIONS_IN_USE = 8;
export const BYTES_PER_CONNECTION = DEFAULT_CHUNK_SIZE;
export const RECENT_DELIVERIES_MS = 3000;

/**
 * How many chunks may be sent beyond those that are saved, which limits how
 * much the receiver has to hold in memory.
 */
export const MAX_UNSAVED_CHUNKS = 256;
/** How often the receiver reports how many chunks it has saved. */
export const SAVED_CHUNKS_REPORT_INTERVAL = 32;

/**
 * A chunk that takes this many times longer than usual to arrive is sent
 * again over another connection.
 */
export const OVERDUE_FACTOR = 3;
export const MIN_OVERDUE_MS = 300;
export const OVERDUE_CHECK_INTERVAL_MS = 100;

/** How long a dropped connection gets to recover before it is replaced. */
export const MESH_REPLACE_DELAY_MS = 3000;
/** How long a new connection gets to open before another one is tried. */
export const MESH_ATTEMPT_TIMEOUT_MS = 20_000;
/** How long to keep trying to reach the peer before giving up on it. */
export const PEER_TIMEOUT_MS = 60_000;
/** How long to wait before asking again for a room the peer will return to. */
export const REJOIN_DELAY_MS = 3000;
