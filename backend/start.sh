#!/usr/bin/env bash
cd "$(dirname "$0")"

# Start mock data streamer in background
python mock_data_streamer.py &

# Use Render's dynamic port
exec python -m uvicorn main:app --host 0.0.0.0 --port $PORT