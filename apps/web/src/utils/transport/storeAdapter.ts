import { useTransferStore } from "../../store";
import type { TransferStoreAdapter } from "./types";

/**
 * Gives one session access to the store that all pages share. Once detached,
 * whatever the session still has in progress can no longer affect the page
 * that comes after it.
 */
export function createTransferStoreAdapter(): TransferStoreAdapter {
  let isDetached = false;

  return {
    update: (state) => {
      if (!isDetached) {
        useTransferStore.getState().update(state);
      }
    },
    resetTransfer: () => {
      if (!isDetached) {
        useTransferStore.getState().resetTransfer();
      }
    },
    detach: () => {
      if (!isDetached) {
        isDetached = true;
        useTransferStore.getState().resetAll();
      }
    },
  };
}
