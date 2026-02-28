#!/usr/bin/env bash
# Change to the backend directory (this script is located in backend/)
cd "$(dirname "$0")"

# Start mock data streamer in the background
python mock_data_streamer.py &

# Start uvicorn in foreground so Render manages the main process
exec python -m uvicorn main:app --host 0.0.0.0 --port 8000
