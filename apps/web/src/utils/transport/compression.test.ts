import { describe, expect, it } from "vitest";
import { FflateCompressionAdapter } from "./compression";

describe("FflateCompressionAdapter", () => {
  const adapter = new FflateCompressionAdapter();
  const chunk = new TextEncoder().encode("all work and no play ".repeat(500));

  it("restores what it compressed", () => {
    const compressed = adapter.deflate(chunk);
    expect(compressed.byteLength).toBeLessThan(chunk.byteLength / 10);
    expect(Array.from(adapter.inflate(compressed, chunk.byteLength))).toEqual(
      Array.from(chunk)
    );
  });

  it("refuses a chunk that is shorter than announced", () => {
    expect(() =>
      adapter.inflate(adapter.deflate(chunk), chunk.byteLength + 1)
    ).toThrow("did not match the expected size");
  });
});
