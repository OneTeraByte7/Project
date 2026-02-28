import { useEffect, useState, useRef, useMemo } from "react";
import { MapContainer, TileLayer, Marker, Popup, Circle, Polyline, Tooltip, CircleMarker } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";

// workaround for default icon path issues in React (Vite handles assets via import)
import iconUrl from "leaflet/dist/images/marker-icon.png";
import iconRetinaUrl from "leaflet/dist/images/marker-icon-2x.png";
import shadowUrl from "leaflet/dist/images/marker-shadow.png";

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl,
  iconUrl,
  shadowUrl,
});

export default function MapPage({ devices, apiUrl, activeAlerts = [], logs = [] }) {
  // compute a central view location (average lat/lon)
  // default to a nearby known location so the map tiles load immediately
  const DEFAULT_CENTER = [12.97194, 77.59369];
  const [center, setCenter] = useState(DEFAULT_CENTER);
  const [predictions, setPredictions] = useState({});
  const [suggestions, setSuggestions] = useState({});
  const mapRef = useRef(null);
  const [viewMode, setViewMode] = useState("outdoor"); // outdoor | indoor

  // compute per-device alert severity from activeAlerts
  const deviceSeverity = useMemo(() => {
    const sev = {}; // device_id -> "NONE"|"WARNING"|"CRITICAL"
    const rank = { NONE: 0, WARNING: 1, CRITICAL: 2 };
    activeAlerts.forEach((a) => {
      const s = a.severity || "WARNING";
      [a.device_a, a.device_b].forEach((d) => {
        const cur = sev[d] || "NONE";
        if (rank[s] > rank[cur]) sev[d] = s;
      });
    });
    return sev;
  }, [activeAlerts]);

  useEffect(() => {
    const vals = Object.values(devices);
    if (vals.length === 0) {
      // keep default center
      return;
    }
    const avgLat = vals.reduce((sum, s) => sum + (s.lat || 0), 0) / vals.length;
    const avgLon = vals.reduce((sum, s) => sum + (s.lon || 0), 0) / vals.length;
    setCenter([avgLat, avgLon]);
  }, [devices]);

  // Pan the map when center updates (don't remount the map)
  useEffect(() => {
    if (!mapRef.current) return;
    try {
      const map = mapRef.current;
      if (Array.isArray(center) && center.length === 2) {
        map.setView(center, map.getZoom());
        // ensure proper rendering when container was hidden/reshown
        setTimeout(() => map.invalidateSize && map.invalidateSize(), 200);
      }
    } catch (e) {
      // ignore
    }
  }, [center]);

  // Fetch predictions for each device when devices update
  useEffect(() => {
    const ids = Object.keys(devices);
    if (ids.length === 0) return;

    let cancelled = false;

    async function fetchAll() {
      try {
        const promises = ids.map((id) =>
          fetch(`${apiUrl}/predict/${id}?horizon=5&steps=10`).then((r) => r.json()).catch(() => null)
        );
        const results = await Promise.all(promises);
        if (cancelled) return;
        const preds = {};
        results.forEach((res) => {
          if (res && res.device_id && res.trajectory) preds[res.device_id] = res.trajectory;
        });
        setPredictions(preds);

        // Compute simple safety suggestions by comparing min predicted distances
        const CRITICAL = 8.0;
        const WARNING = 20.0;

        function haversine(lat1, lon1, lat2, lon2) {
          const toRad = (d) => (d * Math.PI) / 180.0;
          const R = 6371000.0;
          const dLat = toRad(lat2 - lat1);
          const dLon = toRad(lon2 - lon1);
          const a = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon/2)**2;
          return 2 * R * Math.asin(Math.sqrt(a));
        }

        const sugg = {};
        ids.forEach((idA) => {
          const trajA = preds[idA] || [];
          let minDist = Infinity;
          ids.forEach((idB) => {
            if (idA === idB) return;
            const trajB = preds[idB] || [];
            const steps = Math.min(trajA.length, trajB.length);
            for (let i = 0; i < steps; i++) {
              const pa = trajA[i];
              const pb = trajB[i];
              const d = haversine(pa.lat, pa.lon, pb.lat, pb.lon);
              if (d < minDist) minDist = d;
            }
          });
          if (!isFinite(minDist)) {
            sugg[idA] = "Maintain";
          } else if (minDist <= CRITICAL) {
            sugg[idA] = "STOP";
          } else if (minDist <= WARNING) {
            sugg[idA] = "Slow down";
          } else {
            sugg[idA] = "Maintain";
          }
        });
        setSuggestions(sugg);
      } catch (e) {
        // ignore
      }
    }

    fetchAll();
    const iv = setInterval(fetchAll, 2000); // refresh predictions periodically
    return () => { cancelled = true; clearInterval(iv); };
  }, [devices, apiUrl]);
  // Prepare filtered list for rendering (fallback to all if none match)
  const filteredEntries = Object.entries(devices).filter(([id, d]) => {
    const isIndoor = (d.mode || "").toString().toUpperCase().includes("INDOOR") || !!d.gps_degraded;
    return viewMode === "indoor" ? isIndoor : !isIndoor;
  });
  const listToShow = filteredEntries;

  return (
    <div className="pt-20 px-4 pb-8 max-w-7xl mx-auto">
      <div className="h-[80vh]">
        <MapContainer
          center={center}
          zoom={13}
          scrollWheelZoom
          className="h-full rounded-lg"
          style={{ height: "80vh", minHeight: "400px", width: "100%" }}
          whenCreated={(m) => {
            mapRef.current = m;
            // often Leaflet needs an invalidateSize after the map is visible
            setTimeout(() => m.invalidateSize && m.invalidateSize(), 200);
          }}
        >
          <TileLayer
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          />
          {filteredEntries.length === 0 && (
            <div className="absolute left-4 top-4 z-50 bg-yellow-700 text-black px-2 py-1 rounded text-xs">
              No devices matched "{viewMode}" filter
            </div>
          )}
          {listToShow.map(([id, d]) => {
            if (d.lat == null || d.lon == null) return null;
            const sev = deviceSeverity[id] || "NONE";
            const color = sev === "CRITICAL" ? "#ff3b30" : sev === "WARNING" ? "#ff9f0a" : "#0ff";
            return (
              <CircleMarker key={id} center={[d.lat, d.lon]} radius={6} pathOptions={{ color, fillColor: color, fillOpacity: 0.9 }}>
                <Popup>
                  <div className="font-mono text-xs">
                    <div>{d.name || id}</div>
                    <div>Speed: {(d.speed_mps || 0).toFixed(2)} m/s</div>
                    <div>Heading: {(d.heading_deg || 0).toFixed(1)}°</div>
                    <div>Suggestion: {suggestions[id] || "—"}</div>
                    <div>Alert: {sev}</div>
                  </div>
                </Popup>
                {sev !== "NONE" && <Circle center={[d.lat, d.lon]} radius={10} pathOptions={{ color, weight: 2, opacity: 0.6 }} />}
              </CircleMarker>
            );
          })}
          {/* Draw prediction polylines */}
          {Object.entries(predictions)
            .filter(([id]) => {
              const d = devices[id];
              if (!d) return false;
              const isIndoor = (d.mode || "").toString().toUpperCase().includes("INDOOR") || !!d.gps_degraded;
              return viewMode === "indoor" ? isIndoor : !isIndoor;
            })
            .map(([id, traj]) => {
              if (!traj || traj.length === 0) return null;
              const latlngs = traj.map((p) => [p.lat, p.lon]);
              return <Polyline key={`pred-${id}`} pathOptions={{ color: "#ff0" }} positions={latlngs} />;
            })}
          {/* Draw active collision alerts */}
          {activeAlerts
            .filter((a) => {
              const da = devices[a.device_a];
              const db = devices[a.device_b];
              if (!da || !db) return false;
              const aIndoor = (da.mode || "").toString().toUpperCase().includes("INDOOR") || !!da.gps_degraded;
              const bIndoor = (db.mode || "").toString().toUpperCase().includes("INDOOR") || !!db.gps_degraded;
              // show alert if either side matches selected view
              return viewMode === "indoor" ? (aIndoor || bIndoor) : (!aIndoor || !bIndoor);
            })
            .map((a) => {
            try {
              const da = devices[a.device_a];
              const db = devices[a.device_b];
              if (!da || !db || da.lat == null || db.lat == null) return null;
              const p1 = [da.lat, da.lon];
              const p2 = [db.lat, db.lon];
              const mid = [(da.lat + db.lat) / 2, (da.lon + db.lon) / 2];
              const color = a.severity === "CRITICAL" ? "#ff0000" : "#ff8800";
              return (
                <>
                  <Polyline key={`alert-line-${a.alert_id}`} pathOptions={{ color, weight: 4, dashArray: "6 4" }} positions={[p1, p2]} />
                  <Circle key={`alert-mid-${a.alert_id}`} center={mid} radius={Math.max(5, a.distance_m)} pathOptions={{ color }}>
                    <Tooltip permanent direction="top">
                      <div className="font-mono text-xs">
                        <div><strong>{a.severity}</strong></div>
                        <div>{a.device_a} ↔ {a.device_b}</div>
                        <div>dist: {a.distance_m} m</div>
                        <div>ttc: {a.ttc_sec ?? "N/A"} s</div>
                      </div>
                    </Tooltip>
                  </Circle>
                </>
              );
            } catch (e) {
              return null;
            }
            })}
        </MapContainer>
      </div>
      {/* View mode toggle (Indoor / Outdoor) - capsule switch */}
      <div className="fixed left-6 top-24 bg-transparent p-2" style={{ zIndex: 10000 }}>
        <div className="text-gray-300 text-[11px] mb-1">View</div>
        <div
          role="switch"
          aria-checked={viewMode === "indoor"}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setViewMode(viewMode === "indoor" ? "outdoor" : "indoor");
            }
          }}
          className="w-36 h-10 relative bg-[#07101a] rounded-full p-1 cursor-pointer shadow-inner"
          onClick={() => setViewMode(viewMode === "indoor" ? "outdoor" : "indoor")}
        >
          {/* sliding thumb */}
          <div
            aria-hidden
            className="absolute top-1 left-1 h-8 rounded-full bg-gradient-to-b from-white/90 to-gray-200/80 shadow-md transition-transform duration-200"
            style={{ width: 'calc(50% - 8px)', transform: viewMode === 'indoor' ? 'translateX(100%)' : 'translateX(0)' }}
          />

          <div className="relative z-10 grid grid-cols-2 h-full text-sm font-semibold text-center items-center select-none">
            <div className={`transition-colors duration-150 ${viewMode === 'outdoor' ? 'text-black' : 'text-gray-400'}`}>Outdoor</div>
            <div className={`transition-colors duration-150 ${viewMode === 'indoor' ? 'text-black' : 'text-gray-400'}`}>Indoor</div>
          </div>
        </div>
      </div>
      {/* Logs panel */}
      <div
        className="fixed right-4 bottom-4 w-80 max-h-64 overflow-y-auto bg-black/70 border border-[#0FF]/20 p-2 rounded text-xs pointer-events-auto"
        style={{ zIndex: 10000 }}
      >
        <div className="text-[#0FF] text-sm font-semibold mb-1">Live Logs</div>
        {logs.slice(-20).reverse().map((l, i) => (
          <div key={`${l.ts}-${i}`} className="text-gray-200/90 mb-1">
            <div className="text-[10px] text-gray-400">{new Date(l.ts * 1000).toLocaleTimeString()}</div>
            <div>{l.name || l.device_id}: {l.speed_mps} m/s · {l.mode}</div>
            <div className="text-[11px] text-gray-400">{l.lat}, {l.lon}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
