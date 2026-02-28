"""
Low-Cost Mobile-Based Autonomous Navigation System
FastAPI Backend — main.py

Endpoints:
  GET  /             → Health check
  GET  /status       → System & sensor health
  GET  /devices      → All active device states
  POST /ingest       → Accept raw sensor packet from a device
  GET  /predict/{id} → Trajectory prediction for a device
  GET  /alerts       → Active collision alerts
  WS   /stream       → WebSocket — push fused state + alerts every 100 ms
"""

import asyncio
import json
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import asdict
from typing import Dict, List, Optional

import numpy as np
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from fusion_engine import EKFNavigationFilter, FusedState, SensorPacket
from navigation import (
    CollisionDetector,
    predict_trajectory,
    TrajectoryPoint,
    BLEBeacon,
    trilaterate_ble,
)

# ─────────────────────────────────────────────────────────────────────────────
# Application state (in-memory; replace with Redis for production)
# ─────────────────────────────────────────────────────────────────────────────

ekf_filters: Dict[str, EKFNavigationFilter] = {}
device_states: Dict[str, FusedState] = {}
device_names: Dict[str, str] = {}
collision_detector = CollisionDetector()
ws_clients: List[WebSocket] = []
system_start_time = time.time()

# Persistent alerts store (append-only JSON lines)
ALERTS_FILE = "alerts.json"
persisted_alert_ids = set()
LOGS_FILE = "events.jsonl"
recent_logs: List[Dict] = []

def load_persisted_logs(limit: int = 200) -> List[Dict]:
    logs = []
    try:
        with open(LOGS_FILE, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    logs.append(json.loads(line))
                except Exception:
                    continue
    except FileNotFoundError:
        pass
    return logs[-limit:]

def append_log(entry: Dict):
    try:
        with open(LOGS_FILE, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, default=str) + "\n")
    except Exception:
        pass
    recent_logs.append(entry)
    # keep bounded
    if len(recent_logs) > 500:
        recent_logs.pop(0)

def load_persisted_alerts() -> List[Dict]:
    alerts = []
    try:
        with open(ALERTS_FILE, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                a = json.loads(line)
                alerts.append(a)
                persisted_alert_ids.add(a.get("alert_id"))
    except FileNotFoundError:
        pass
    return alerts

def append_persisted_alert(a: Dict):
    aid = a.get("alert_id")
    if aid in persisted_alert_ids:
        return
    try:
        with open(ALERTS_FILE, "a", encoding="utf-8") as f:
            f.write(json.dumps(a, default=str) + "\n")
        persisted_alert_ids.add(aid)
    except Exception:
        # don't crash the server for file I/O errors
        pass

# Simulated BLE beacon map (would come from DB in production)
BLE_BEACONS: List[BLEBeacon] = [
    BLEBeacon("beacon_01", 12.97194, 77.59369, ref_rssi=-45.0),
    BLEBeacon("beacon_02", 12.97200, 77.59390, ref_rssi=-45.0),
    BLEBeacon("beacon_03", 12.97180, 77.59410, ref_rssi=-45.0),
    BLEBeacon("beacon_04", 12.97210, 77.59380, ref_rssi=-45.0),
]

# ─────────────────────────────────────────────────────────────────────────────
# Lifespan — background broadcast task
# ─────────────────────────────────────────────────────────────────────────────

async def broadcast_loop():
    """Push system snapshot to all connected WebSocket clients every 100 ms."""
    while True:
        await asyncio.sleep(0.1)
        if not ws_clients or not device_states:
            continue
        alerts = collision_detector.check(device_states)
        # Persist any new alerts so UI can show historical alerts
        for a in alerts:
            append_persisted_alert(asdict(a))
        payload = {
            "type": "update",
            "ts": time.time(),
            "devices": {
                did: asdict(s) for did, s in device_states.items()
            },
            "alerts": [asdict(a) for a in alerts],
            "logs": recent_logs[-50:],
        }
        dead: List[WebSocket] = []
        for ws in ws_clients:
            try:
                await ws.send_text(json.dumps(payload))
            except Exception:
                dead.append(ws)
        for ws in dead:
            ws_clients.remove(ws)


@asynccontextmanager
async def lifespan(app: FastAPI):
    task = asyncio.create_task(broadcast_loop())
    yield
    task.cancel()


# ─────────────────────────────────────────────────────────────────────────────
# App
# ─────────────────────────────────────────────────────────────────────────────

app = FastAPI(
    title="Mobile Autonomous Navigation API",
    description="EKF sensor fusion, path prediction, collision detection, BLE indoor nav",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# ─────────────────────────────────────────────────────────────────────────────
# Pydantic schemas
# ─────────────────────────────────────────────────────────────────────────────

class SensorPayload(BaseModel):
    device_id: Optional[str] = None
    device_name: Optional[str] = "Device"
    acc: List[float] = Field(..., min_length=3, max_length=3)
    gyro: List[float] = Field(..., min_length=3, max_length=3)
    mag: List[float] = Field(..., min_length=3, max_length=3)
    gps: List[float] = Field(..., min_length=2, max_length=2)
    baro: float
    ble_rssi: List[float] = []
    timestamp: Optional[float] = None


class PredictResponse(BaseModel):
    device_id: str
    horizon_sec: float
    trajectory: list


# ─────────────────────────────────────────────────────────────────────────────
# Endpoints
# ─────────────────────────────────────────────────────────────────────────────

@app.get("/")
async def root():
    return {
        "service": "Mobile Autonomous Navigation",
        "status": "running",
        "uptime_sec": round(time.time() - system_start_time, 1),
        "active_devices": len(device_states),
    }


@app.get("/status")
async def get_status():
    """System health — per-device sensor status."""
    health = {}
    for did, state in device_states.items():
        health[did] = {
            "name": device_names.get(did, did),
            "mode": state.mode,
            "gps_accuracy_m": state.gps_accuracy,
            "sensors": state.sensor_health,
            "last_update_sec_ago": round(time.time() - state.timestamp, 2),
        }
    return {
        "system": "OK",
        "uptime_sec": round(time.time() - system_start_time, 1),
        "active_devices": len(device_states),
        "devices": health,
    }


@app.post("/ingest")
async def ingest_sensor_data(payload: SensorPayload):
    """
    Receive a raw sensor packet, run EKF fusion, store state.
    If GPS accuracy is low, switch to BLE trilateration.
    """
    device_id = payload.device_id or str(uuid.uuid4())
    device_names[device_id] = payload.device_name or device_id

    # Ensure a filter exists per device
    if device_id not in ekf_filters:
        ekf_filters[device_id] = EKFNavigationFilter()

    packet = SensorPacket(
        acc=payload.acc,
        gyro=payload.gyro,
        mag=payload.mag,
        gps=payload.gps,
        baro=payload.baro,
        ble_rssi=payload.ble_rssi,
        timestamp=payload.timestamp or time.time(),
    )

    fused = ekf_filters[device_id].update(packet)

    # ── BLE indoor fallback ──────────────────────────────────────────────────
    if fused.mode == "INDOOR_BLE" and len(payload.ble_rssi) >= 3:
        ble_result = trilaterate_ble(
            BLE_BEACONS[: len(payload.ble_rssi)], payload.ble_rssi
        )
        if ble_result:
            fused.lat, fused.lon = ble_result
            fused.mode = "INDOOR_BLE"

    device_states[device_id] = fused

    # Append a short log entry for the UI
    # Compute a simple 5s prediction and nearest predicted distance to other devices
    try:
        traj = predict_trajectory(fused, horizon_sec=5.0, steps=10)
        # find min distance between this trajectory and other devices' current positions
        def hav(lat1, lon1, lat2, lon2):
            import math
            R = 6371000.0
            toRad = math.radians
            dLat = toRad(lat2 - lat1)
            dLon = toRad(lon2 - lon1)
            a = math.sin(dLat/2)**2 + math.cos(toRad(lat1))*math.cos(toRad(lat2))*math.sin(dLon/2)**2
            return 2 * R * math.asin(math.sqrt(a))

        min_dist = None
        for other_id, other_state in device_states.items():
            if other_id == device_id:
                continue
            for p in traj:
                d = hav(p.lat, p.lon, other_state.lat, other_state.lon)
                if min_dist is None or d < min_dist:
                    min_dist = d

        log_entry = {
            "ts": time.time(),
            "device_id": device_id,
            "name": device_names.get(device_id),
            "lat": round(fused.lat, 8),
            "lon": round(fused.lon, 8),
            "speed_mps": round(fused.speed_mps, 2),
            "mode": fused.mode,
            "predicted": {
                "horizon_sec": 5.0,
                "predicted_speed_mps": round(fused.speed_mps, 2),
                "predicted_min_distance_m": round(min_dist or 0.0, 2),
            },
        }
    except Exception:
        log_entry = {
            "ts": time.time(),
            "device_id": device_id,
            "name": device_names.get(device_id),
            "lat": round(fused.lat, 8),
            "lon": round(fused.lon, 8),
            "speed_mps": round(fused.speed_mps, 2),
            "mode": fused.mode,
        }

    append_log(log_entry)

    return {
        "device_id": device_id,
        "fused": asdict(fused),
    }


@app.get("/devices")
async def get_all_devices():
    """Return current fused state for all active devices."""
    return {
        did: {**asdict(s), "name": device_names.get(did, did)}
        for did, s in device_states.items()
    }


@app.get("/predict/{device_id}")
async def predict_path(device_id: str, horizon: float = 5.0, steps: int = 10):
    """
    Predict trajectory for a device `horizon` seconds into the future.
    Query params:
      - horizon: prediction horizon in seconds (1-10)
      - steps: number of waypoints
    """
    if device_id not in device_states:
        # Device not yet seen — return empty trajectory rather than 404
        return {
            "device_id": device_id,
            "current": None,
            "horizon_sec": horizon,
            "trajectory": [],
        }
    if not (1.0 <= horizon <= 10.0):
        raise HTTPException(status_code=400, detail="horizon must be between 1 and 10 seconds")

    state = device_states[device_id]
    traj = predict_trajectory(state, horizon_sec=horizon, steps=steps)
    return {
        "device_id": device_id,
        "current": asdict(state),
        "horizon_sec": horizon,
        "trajectory": [asdict(p) for p in traj],
    }


@app.get("/alerts")
async def get_alerts():
    """Return all active collision alerts."""
    active = [asdict(a) for a in collision_detector.check(device_states)]
    history = load_persisted_alerts()
    return {
        "active_count": len(active),
        "active": active,
        "history_count": len(history),
        "history": history,
    }


@app.get("/logs")
async def get_logs(limit: int = 100):
    """Return recent logs plus persisted history."""
    history = load_persisted_logs(limit=500)
    return {
        "recent": recent_logs[-limit:],
        "history_count": len(history),
        "history": history[-limit:],
    }


# ─────────────────────────────────────────────────────────────────────────────
# WebSocket — real-time stream
# ─────────────────────────────────────────────────────────────────────────────

@app.websocket("/stream")
async def websocket_stream(websocket: WebSocket):
    """
    WebSocket endpoint.
    On connect: sends current snapshot immediately.
    Then: receives updates every 100 ms via broadcast_loop().
    Client may also send JSON packets for ingestion:
      { "type": "ingest", "payload": <SensorPayload> }
    """
    await websocket.accept()
    ws_clients.append(websocket)

    # Send immediate snapshot
    if device_states:
        await websocket.send_text(json.dumps({
            "type": "snapshot",
            "ts": time.time(),
            "devices": {did: asdict(s) for did, s in device_states.items()},
            "alerts": [asdict(a) for a in collision_detector.check(device_states)],
        }))

    try:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
                if msg.get("type") == "ingest":
                    p = msg["payload"]
                    payload = SensorPayload(**p)
                    await ingest_sensor_data(payload)
            except Exception as e:
                await websocket.send_text(json.dumps({"type": "error", "detail": str(e)}))
    except WebSocketDisconnect:
        if websocket in ws_clients:
            ws_clients.remove(websocket)


# ─────────────────────────────────────────────────────────────────────────────
# Dev entry point
# ─────────────────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)