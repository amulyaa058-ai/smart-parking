# Smart Parking Occupancy and Guidance Service
React (Vite) + FastAPI + MongoDB, JWT auth with roles, Server-Sent Events for live updates.

## Run
**Backend** (port 8000)
```
cd backend
pip install -r requirements.txt
uvicorn main:app --reload --port 8000
```
Uses MongoDB at mongodb://localhost:27017 (set MONGO_URI to change). If MongoDB is not running it falls back to in-memory mongomock so the demo still works.

**Frontend** (port 5173)
```
cd frontend
npm install
npm run dev
```
Open http://localhost:5173

## Logins
- Admin: admin@parking.com / admin123 (Admin Login button)
- Driver: click Create Account

## Demo flow
1. Open two windows: driver and admin.
2. Driver books a slot -> admin view and map update instantly.
3. Admin > Parking Activity > Start Simulation -> slots change live in the driver's Parking Map.
