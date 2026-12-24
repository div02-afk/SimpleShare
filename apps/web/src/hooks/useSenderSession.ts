import { useCallback, useEffect, useState } from "react";
import { createTransferStoreAdapter } from "../utils/transport/storeAdapter";
import SenderSession from "../utils/transport/senderSession";

const MAX_SERVER_RETRIES = 5;
const RETRY_BASE_DELAY_MS = 1000;

interface OpenRoom {
  session: SenderSession;
  roomId: string;
}

export function useSenderSession() {
  const [openRoom, setOpenRoom] = useState<OpenRoom | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(1);

  useEffect(() => {
    // Every run of the effect needs its own session, since cleaning up
    // disposes it for good.
    const session = new SenderSession(createTransferStoreAdapter());
    let isCancelled = false;
    let retries = 0;
    let retryTimeout: number | null = null;

    const initialize = async () => {
      try {
        const { roomId } = await session.init();
        if (!isCancelled) {
          setOpenRoom({ session, roomId });
        }
      } catch (error) {
        if (isCancelled) {
          return;
        }

        if (retries === MAX_SERVER_RETRIES) {
          setInitError(
            error instanceof Error
              ? error.message
              : "Unable to reach the signaling server."
          );
          return;
        }

        retries += 1;
        retryTimeout = window.setTimeout(() => {
          void initialize();
        }, RETRY_BASE_DELAY_MS * retries);
      }
    };

    void initialize();

    return () => {
      isCancelled = true;
      if (retryTimeout !== null) {
        window.clearTimeout(retryTimeout);
      }
      session.dispose();
    };
  }, [attempt]);

  const retry = useCallback(() => {
    setOpenRoom(null);
    setInitError(null);
    setAttempt((previousAttempt) => previousAttempt + 1);
  }, []);

  return {
    session: openRoom?.session ?? null,
    roomId: openRoom?.roomId ?? "",
    initError,
    retry,
  };
}
