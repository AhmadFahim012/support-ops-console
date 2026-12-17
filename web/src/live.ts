import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

/**
 * Subscribes to server change events (SSE). On every event we refetch from the API rather than patching local
 * state: the server is the only source of truth, so two consoles can never drift apart.
 * Polling in the queries is the fallback if the stream drops.
 */
export function useLiveUpdates(): boolean {
  const qc = useQueryClient();
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const es = new EventSource("/api/events");
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false); // EventSource reconnects automatically
    es.onmessage = (msg) => {
      try {
        const e = JSON.parse(msg.data) as { type: string; ticketId?: number };
        if (e.type === "ticket_changed") {
          void qc.invalidateQueries({ queryKey: ["tickets"] });
          void qc.invalidateQueries({ queryKey: ["ticket", e.ticketId] });
          void qc.invalidateQueries({ queryKey: ["db"] });
        } else if (e.type === "reset") {
          void qc.invalidateQueries(); // everything changed
        }
      } catch {
        /* ignore malformed events */
      }
    };
    return () => es.close();
  }, [qc]);

  return connected;
}
