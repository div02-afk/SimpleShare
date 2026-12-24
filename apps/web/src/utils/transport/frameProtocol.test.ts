import { describe, expect, it } from "vitest";
import {
  decodeFrame,
  decodeMessage,
  encodeFrame,
  encodeMessage,
} from "./frameProtocol";
import type { DataFrame, TransferMessage } from "./types";

describe("frameProtocol", () => {
  it.each<DataFrame>([
    {
      transferId: 3,
      index: 70_000,
      encoding: "raw",
      originalByteLength: 4,
      payload: new Uint8Array([1, 2, 3, 4]),
    },
    {
      transferId: 4_000_000_000,
      index: 0,
      encoding: "deflate",
      originalByteLength: 11,
      payload: new Uint8Array([120, 156, 0]),
    },
  ])("round-trips $encoding frames", (frame) => {
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
  });

  it("ignores malformed frames", () => {
    const frame = new Uint8Array(
      encodeFrame({
        transferId: 1,
        index: 0,
        encoding: "raw",
        originalByteLength: 3,
        payload: new Uint8Array([1, 2, 3]),
      })
    );
    const unknownEncoding = frame.slice();
    unknownEncoding[0] = 9;

    expect(decodeFrame(new ArrayBuffer(4))).toBeNull();
    expect(decodeFrame(frame.slice(0, -1).buffer)).toBeNull();
    expect(decodeFrame(unknownEncoding.buffer)).toBeNull();
  });

  it("round-trips messages and ignores anything else", () => {
    const message: TransferMessage = {
      type: "chunk-ack",
      transferId: 2,
      index: 5,
    };

    expect(decodeMessage(encodeMessage(message))).toEqual(message);
    for (const text of ["", "null", "[]", "{}", '{"type":"chunk-ack"}']) {
      expect(decodeMessage(text)).toBeNull();
    }
  });
});
