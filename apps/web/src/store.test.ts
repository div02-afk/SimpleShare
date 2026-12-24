import { beforeEach, describe, expect, it } from "vitest";
import { useTransferStore } from "./store";
import { createTransferStoreAdapter } from "./utils/transport/storeAdapter";

const store = () => useTransferStore.getState();

describe("transfer store", () => {
  beforeEach(() => {
    store().resetAll();
  });

  it("preserves connection state when resetting transfer", () => {
    const connection = {
      isConnected: true,
      peerStatus: "connected",
      signalingStatus: "connected",
      signalingLatencyMs: 42,
      connectionStage: "checking-ice",
    } as const;
    store().update({
      ...connection,
      transferStatus: "failed",
      error: "boom",
      sizeReceived: 5,
    });

    store().resetTransfer();

    expect(store()).toMatchObject({
      ...connection,
      transferStatus: "idle",
      error: null,
      sizeReceived: 0,
    });
  });

  it("starts clean for the next page and ignores the previous one", () => {
    const previous = createTransferStoreAdapter();
    previous.update({ signalingStatus: "connected", error: "boom" });

    previous.detach();
    previous.update({ error: "late" });
    previous.resetTransfer();

    expect(store()).toMatchObject({
      signalingStatus: "connecting",
      connectionStage: "idle",
      error: null,
    });

    createTransferStoreAdapter().update({ error: "current" });
    previous.detach();
    expect(store().error).toBe("current");
  });
});
