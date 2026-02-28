import { useState, useEffect, useRef, useCallback } from "react";

const DEFAULT_WS = import.meta.env.VITE_WS_URL || "ws://localhost:8000/stream";
const DEFAULT_API = import.meta.env.VITE_API_URL || "http://localhost:8000";

export function useNavigation(wsUrl = DEFAULT_WS, apiUrl = DEFAULT_API) {
  const [devices, setDevices] = useState({});
  const [alerts, setAlerts] = useState([]);
  const [activeAlerts, setActiveAlerts] = useState([]);
  const [logs, setLogs] = useState([]);
  const [connected, setConnected] = useState(false);
  const [latency, setLatency] = useState(0);
  const wsRef = useRef(null);
  const pingRef = useRef(null);

  const connect = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) return;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      setConnected(true);
      pingRef.current = Date.now();
      // Fetch persisted historical alerts once on connect
      fetch(`${apiUrl}/alerts`)
        .then((r) => r.json())
        .then((data) => {
          const hist = data.history || [];
          setAlerts((cur) => {
            // merge unique by alert_id
            const seen = new Set(cur.map((a) => a.alert_id));
            const merged = [...cur];
            hist.forEach((a) => {
              if (!seen.has(a.alert_id)) {
                merged.push(a);
                seen.add(a.alert_id);
              }
            });
            return merged;
          });
        })
        .catch(() => {});
        // Fetch recent logs
        fetch(`${apiUrl}/logs`)
          .then((r) => r.json())
          .then((data) => {
            setLogs(data.recent || []);
          })
          .catch(() => {});
    };

    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === "update" || msg.type === "snapshot") {
        setLatency(Date.now() - (pingRef.current || Date.now()));
        pingRef.current = Date.now();
        if (msg.devices) setDevices(msg.devices);
          if (msg.logs) setLogs(msg.logs);
        if (msg.alerts) {
          // update active alerts (real-time)
          setActiveAlerts(msg.alerts);
          // merge into historical alerts list
          setAlerts((cur) => {
          // merge active alerts into existing list (avoid duplicates)
          const seen = new Set(cur.map((a) => a.alert_id));
          const merged = [...cur];
          msg.alerts.forEach((a) => {
            if (!seen.has(a.alert_id)) {
              merged.push(a);
              seen.add(a.alert_id);
            }
          });
          return merged;
          });
        }
      }
    };

    ws.onerror = () => setConnected(false);
    ws.onclose = () => {
      setConnected(false);
      setTimeout(connect, 2000); // auto-reconnect
    };
  }, [wsUrl]);

  useEffect(() => {
    connect();
    return () => wsRef.current?.close();
  }, [connect]);

  return { devices, alerts, activeAlerts, logs, connected, latency };
}