import type { ChunkEncoding, DataFrame, TransferMessage } from "./types";

const CHUNK_ENCODING_IDS: Record<ChunkEncoding, number> = { raw: 0, deflate: 1 };

// encoding (1) | transfer ID (4) | chunk index (4) | original length (4)
const HEADER_BYTES = 13;

export function encodeFrame(frame: DataFrame): ArrayBuffer {
  const buffer = new ArrayBuffer(HEADER_BYTES + frame.payload.byteLength);
  const view = new DataView(buffer);

  view.setUint8(0, CHUNK_ENCODING_IDS[frame.encoding]);
  view.setUint32(1, frame.transferId, true);
  view.setUint32(5, frame.index, true);
  view.setUint32(9, frame.originalByteLength, true);
  new Uint8Array(buffer, HEADER_BYTES).set(frame.payload);

  return buffer;
}

/** Returns null for anything that is not a well-formed frame. */
export function decodeFrame(buffer: ArrayBuffer): DataFrame | null {
  if (buffer.byteLength < HEADER_BYTES) {
    return null;
  }

  const view = new DataView(buffer);
  const encodingId = view.getUint8(0);
  const encoding = (["raw", "deflate"] as const).find(
    (name) => CHUNK_ENCODING_IDS[name] === encodingId
  );
  const originalByteLength = view.getUint32(9, true);
  const payload = new Uint8Array(buffer, HEADER_BYTES);
  if (
    !encoding ||
    (encoding === "raw" && payload.byteLength !== originalByteLength)
  ) {
    return null;
  }

  return {
    transferId: view.getUint32(1, true),
    index: view.getUint32(5, true),
    encoding,
    originalByteLength,
    payload,
  };
}

export function encodeMessage(message: TransferMessage): string {
  return JSON.stringify(message);
}

/** Returns null for anything that is not a transfer message. */
export function decodeMessage(text: string): TransferMessage | null {
  try {
    const message = JSON.parse(text) as Partial<TransferMessage> | null;
    return typeof message?.type === "string" &&
      typeof message.transferId === "number"
      ? (message as TransferMessage)
      : null;
  } catch {
    return null;
  }
}
