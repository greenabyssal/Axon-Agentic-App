import { useEffect, useRef, useState } from 'react';
import type { WsEvent } from '@agentapp/shared';
import { getSessionToken } from './api';

export function useAgentWs(onEvent: (event: WsEvent) => void): { connected: boolean } {
  const [connected, setConnected] = useState(false);
  const handlerRef = useRef(onEvent);
  handlerRef.current = onEvent;

  useEffect(() => {
    let closed = false;
    let attempt = 0;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleRetry = () => {
      if (closed) return;
      const delay = Math.min(10000, 500 * Math.pow(2, attempt));
      attempt += 1;
      retryTimer = setTimeout(() => void connect(), delay);
    };

    const connect = async () => {
      if (closed) return;
      let token: string;
      try {
        // Refresh after a failed attempt: the server issues a new token on every restart.
        token = await getSessionToken(attempt > 0);
      } catch {
        scheduleRetry();
        return;
      }
      if (closed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${window.location.host}/ws?token=${encodeURIComponent(token)}`;
      ws = new WebSocket(url);

      ws.onopen = () => {
        attempt = 0;
        setConnected(true);
      };

      ws.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(String(msg.data)) as WsEvent;
          handlerRef.current(parsed);
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onclose = () => {
        setConnected(false);
        scheduleRetry();
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    void connect();

    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      ws?.close();
    };
  }, []);

  return { connected };
}
