import { create } from "zustand";
import type { TransferActions, TransferState, TransferStore } from "./types/transfer";

const createTransferState = (): TransferState => ({
  isConnected: false,
  signalingStatus: "connecting",
  signalingLatencyMs: null,
  peerStatus: "waiting",
  connectionStage: "idle",
  sizeReceived: 0,
  bytesWritten: 0,
  transferSize: 0,
  metadata: null,
  transferStatus: "idle",
  writeMode: null,
  error: null,
  resolvedFileName: null,
});

export const useTransferStore = create<TransferStore>((set) => ({
  ...createTransferState(),
  update: (state) => {
    set(state);
  },
  resetTransfer: () => {
    set((state) => ({
      ...createTransferState(),
      isConnected: state.isConnected,
      signalingStatus: state.signalingStatus,
      signalingLatencyMs: state.signalingLatencyMs,
      peerStatus: state.peerStatus,
      connectionStage: state.connectionStage,
    }));
  },
  resetAll: () => {
    set(createTransferState());
  },
}));

export type { TransferActions, TransferState, TransferStore };

export default useTransferStore;
