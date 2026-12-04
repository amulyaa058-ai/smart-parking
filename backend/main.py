import os, re, time, random, threading, asyncio, uuid, datetime as dt
import bcrypt, jwt
from fastapi import FastAPI, Depends, HTTPException, Header, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from pymongo import MongoClient

SECRET = os.getenv("JWT_SECRET", "smart-parking-secret-change-me-in-production-0123456789")
try:
    _c = MongoClient(os.getenv("MONGO_URI", "mongodb://localhost:27017"), serverSelectionTimeoutMS=1500)
    _c.admin.command("ping"); db = _c["smart_parking"]; print("Using MongoDB")
except Exception:
    import mongomock; db = mongomock.MongoClient()["smart_parking"]
    print("MongoDB not reachable -> using in-memory mongomock (data resets on restart)")

app = FastAPI(title="Smart Parking API")
app.add_middleware(GZipMiddleware, minimum_size=500)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

now = lambda: dt.datetime.now().strftime("%Y-%m-%d %H:%M")
version = [0]
sim = {"on": False}
booking_lock = threading.Lock()
RESERVATION_HOLD_SECONDS = 15 * 60
OCCUPIED_SEED = {"P03", "P06", "P09", "P11"}
LAT, LNG = float(os.getenv("LOT_LAT", "14.4644")), float(os.getenv("LOT_LNG", "75.9218"))  # set to your real parking location
AREAS = [("Zone A", 0.0, 0.0), ("Zone B", 0.0006, 0.0009), ("Zone C", -0.0007, 0.0011)]
SLOT_TYPES = {
    "P01": "ev", "P02": "disabled", "P03": "standard", "P04": "two-wheeler",
    "P05": "standard", "P06": "ev", "P07": "two-wheeler", "P08": "standard",
    "P09": "disabled", "P10": "standard", "P11": "two-wheeler", "P12": "ev",
}
RATE_BY_TYPE = {"standard": 40, "ev": 60, "disabled": 30, "two-wheeler": 20}
ZONE_PREDICTIONS = {
    "Zone A": "Usually busy at 6 PM",
    "Zone B": "Usually busy at 1 PM",
    "Zone C": "Usually quiet in the evening",
}

def bump(): version[0] += 1
def log(msg): db.activity.insert_one({"msg": msg, "time": now(), "ts": time.time()}); bump()
def hash_pw(p): return bcrypt.hashpw(p.encode(), bcrypt.gensalt(rounds=10)).decode()

def seed_slots():
    db.slots.delete_many({})
    docs = []
    for i in range(1, 13):
        sid = f"P{i:02d}"
        area, dlat, dlng = AREAS[(i - 1) // 4]
        stype = SLOT_TYPES[sid]
        docs.append({
            "_id": sid,
            "status": "occupied" if sid in OCCUPIED_SEED else "available",
            "type": stype,
            "rate": RATE_BY_TYPE[stype],
            "zone": "Row A" if i <= 6 else "Row B",
            "area": area,
            "prediction": ZONE_PREDICTIONS[area],
            "lat": LAT + dlat,
            "lng": LNG + dlng,
            "updated": now(),
        })
    db.slots.insert_many(docs)

seed_slots()
db.bookings.create_index("userId")
if not db.users.find_one({"email": "admin@parking.com"}):
    db.users.insert_one({"_id": "admin", "name": "Admin", "email": "admin@parking.com", "phone": "0000000000",
                         "password": hash_pw("admin123"), "role": "admin", "active": True, "created": now()})

def expire_overdue_bookings():
    with booking_lock:
        ts = time.time()
        expired = list(db.bookings.find({"status": "Booked", "expiresAt": {"$lte": ts}}))
        for bk in expired:
            db.bookings.update_one({"_id": bk["_id"], "status": "Booked"}, {"$set": {"status": "Expired"}})
            db.slots.update_one({"_id": bk["slotId"], "status": "reserved"}, {"$set": {"status": "available", "updated": now()}})
            log(f"Booking {bk['_id']} ({bk['slotId']}) expired after 15m")

def _expiry_loop():
    while True:
        time.sleep(2)
        try:
            expire_overdue_bookings()
        except Exception:
            pass

threading.Thread(target=_expiry_loop, daemon=True).start()

def current_user(authorization: str = Header(None), token: str = Query(None)):
    t = token or (authorization or "").replace("Bearer ", "")
    try: uid = jwt.decode(t, SECRET, algorithms=["HS256"])["sub"]
    except Exception: raise HTTPException(401, "Please log in again")
    u = db.users.find_one({"_id": uid})
    if not u or not u.get("active", True): raise HTTPException(401, "Account not available")
    return u

def admin_only(u=Depends(current_user)):
    if u["role"] != "admin": raise HTTPException(403, "Admin access only")
    return u

def driver_only(u=Depends(current_user)):
    if u["role"] != "driver": raise HTTPException(403, "Driver access only")
    return u

pub = lambda u: {"id": u["_id"], "name": u["name"], "email": u["email"], "phone": u["phone"], "role": u["role"],
                 "active": u.get("active", True), "created": u.get("created")}
def out(d): d = dict(d); d["id"] = d.pop("_id"); return d
def token_for(u): return {"token": jwt.encode({"sub": u["_id"], "role": u["role"], "exp": time.time() + 86400}, SECRET, "HS256"), "user": pub(u)}

def parse_dt(val: str) -> dt.datetime:
    s = val.strip().replace("T", " ")
    for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%d %H:%M:%S"):
        try: return dt.datetime.strptime(s, fmt)
        except ValueError: pass
    raise HTTPException(400, "Please enter valid start and end times")

class Reg(BaseModel): name: str; email: str; phone: str; password: str; confirm: str
class Login(BaseModel): email: str; password: str; role: str = "driver"
class Prof(BaseModel): name: str; phone: str
class Book(BaseModel): slotId: str; plate: str; startTime: str; endTime: str
class SlotSet(BaseModel): status: str
class UserSet(BaseModel): active: bool

@app.post("/api/auth/register")
def register(r: Reg):
    email = r.email.strip().lower()
    if not r.name.strip() or "@" not in email or len(r.phone.strip()) < 7: raise HTTPException(400, "Please fill all fields correctly")
    if len(r.password) < 6: raise HTTPException(400, "Password must be at least 6 characters")
    if r.password != r.confirm: raise HTTPException(400, "Passwords do not match")
    if db.users.find_one({"email": email}): raise HTTPException(400, "Email already registered")
    u = {"_id": uuid.uuid4().hex, "name": r.name.strip(), "email": email, "phone": r.phone.strip(),
         "password": hash_pw(r.password), "role": "driver", "active": True, "created": now()}
    db.users.insert_one(u); log(f"New driver registered: {u['name']}")
    return token_for(u)

@app.post("/api/auth/login")
def login(r: Login):
    u = db.users.find_one({"email": r.email.strip().lower()})
    if not u or not bcrypt.checkpw(r.password.encode(), u["password"].encode()): raise HTTPException(401, "Wrong email or password")
    if u["role"] != r.role: raise HTTPException(403, "This is not " + ("an admin" if r.role == "admin" else "a driver") + " account")
    if not u.get("active", True): raise HTTPException(403, "Account is disabled. Contact admin")
    return token_for(u)

@app.get("/api/me")
def me(u=Depends(current_user)): return pub(u)

@app.put("/api/me")
def upd_me(p: Prof, u=Depends(current_user)):
    if not p.name.strip(): raise HTTPException(400, "Name is required")
    db.users.update_one({"_id": u["_id"]}, {"$set": {"name": p.name.strip(), "phone": p.phone.strip()}})
    return pub(db.users.find_one({"_id": u["_id"]}))

@app.get("/api/slots")
def slots(u=Depends(current_user)):
    expire_overdue_bookings()
    return [out(s) for s in db.slots.find().sort("_id", 1)]

@app.post("/api/bookings")
def book(b: Book, u=Depends(driver_only)):
    expire_overdue_bookings()
    plate = re.sub(r"\s+", " ", b.plate.strip().upper())
    if len(plate) < 4 or len(plate) > 15 or not re.match(r"^[A-Z0-9 -]+$", plate):
        raise HTTPException(400, "Enter a valid vehicle number plate (e.g. KA 17 AB 1234)")
    start_dt = parse_dt(b.startTime)
    end_dt = parse_dt(b.endTime)
    mins = int((end_dt - start_dt).total_seconds() // 60)
    if mins < 15: raise HTTPException(400, "Parking duration must be at least 15 minutes")
    if mins > 7 * 24 * 60: raise HTTPException(400, "Parking duration cannot exceed 7 days")

    with booking_lock:
        s = db.slots.find_one({"_id": b.slotId})
        if not s: raise HTTPException(404, "Slot not found")
        r = db.slots.update_one({"_id": b.slotId, "status": "available"}, {"$set": {"status": "reserved", "updated": now()}})
        if r.modified_count == 0: raise HTTPException(409, f"Slot {b.slotId} is already {s['status']}")
        rate = s.get("rate", RATE_BY_TYPE.get(s.get("type", "standard"), 40))
        fee = round(rate * mins / 60.0, 2)
        if fee.is_integer(): fee = int(fee)
        created_ts = time.time()
        bk = {
            "_id": "BK" + uuid.uuid4().hex[:6].upper(),
            "userId": u["_id"],
            "driver": u["name"],
            "slotId": b.slotId,
            "slotType": s.get("type", "standard"),
            "area": s.get("area", "Zone A"),
            "plate": plate,
            "startTime": start_dt.strftime("%Y-%m-%d %H:%M"),
            "endTime": end_dt.strftime("%Y-%m-%d %H:%M"),
            "durationMinutes": mins,
            "hourlyRate": rate,
            "totalFee": fee,
            "date": now(),
            "createdTs": created_ts,
            "expiresAt": created_ts + RESERVATION_HOLD_SECONDS,
            "status": "Booked",
            "cancelledBy": None,
            "checkedInAt": None,
        }
        db.bookings.insert_one(bk)
        log(f"{u['name']} ({plate}) booked {b.slotId}")
        return out(bk)

@app.get("/api/bookings/mine")
def mine(u=Depends(driver_only)):
    expire_overdue_bookings()
    return [out(b) for b in db.bookings.find({"userId": u["_id"]}).sort("createdTs", -1)]

@app.post("/api/bookings/{bid}/cancel")
def cancel(bid: str, u=Depends(driver_only)):
    expire_overdue_bookings()
    b = db.bookings.find_one({"_id": bid, "userId": u["_id"]})
    if not b: raise HTTPException(404, "Booking not found")
    if b["status"] != "Booked": raise HTTPException(400, "This booking cannot be cancelled")
    db.bookings.update_one({"_id": bid}, {"$set": {"status": "Cancelled", "cancelledBy": "driver"}})
    db.slots.update_one({"_id": b["slotId"], "status": "reserved"}, {"$set": {"status": "available", "updated": now()}})
    log(f"{u['name']} cancelled booking {bid} ({b['slotId']})")
    return {"ok": True}

@app.get("/api/admin/bookings")
def all_bookings(u=Depends(admin_only)):
    expire_overdue_bookings()
    return [out(b) for b in db.bookings.find().sort("createdTs", -1)]

@app.post("/api/admin/bookings/{bid}/checkin")
def checkin_booking(bid: str, u=Depends(admin_only)):
    expire_overdue_bookings()
    code = bid.strip().upper()
    if code.startswith("SMARTPARK:"): code = code.split(":", 1)[1].strip()
    with booking_lock:
        b = db.bookings.find_one({"_id": code})
        if not b: raise HTTPException(404, f"Booking {code} not found")
        if b["status"] == "Checked in": raise HTTPException(400, f"Booking {code} is already checked in")
        if b["status"] == "Expired": raise HTTPException(400, f"Booking {code} has expired")
        if b["status"] != "Booked": raise HTTPException(400, f"Cannot check in booking with status: {b['status']}")
        ts_str = now()
        db.bookings.update_one({"_id": code}, {"$set": {"status": "Checked in", "checkedInAt": ts_str}})
        db.slots.update_one({"_id": b["slotId"]}, {"$set": {"status": "occupied", "updated": ts_str}})
        log(f"Admin checked in {b['driver']} ({b.get('plate', '-')}) at {b['slotId']} ({code})")
        return out(db.bookings.find_one({"_id": code}))

@app.post("/api/admin/bookings/{bid}/cancel")
def admin_cancel_booking(bid: str, u=Depends(admin_only)):
    expire_overdue_bookings()
    with booking_lock:
        b = db.bookings.find_one({"_id": bid})
        if not b: raise HTTPException(404, "Booking not found")
        if b["status"] not in ("Booked", "Checked in"):
            raise HTTPException(400, f"Cannot cancel booking with status: {b['status']}")
        db.bookings.update_one({"_id": bid}, {"$set": {"status": "Cancelled", "cancelledBy": "admin"}})
        db.slots.update_one({"_id": b["slotId"], "status": {"$in": ["reserved", "occupied"]}}, {"$set": {"status": "available", "updated": now()}})
        log(f"Admin cancelled booking {bid} ({b['slotId']})")
        return {"ok": True}

@app.get("/api/admin/users")
def users(u=Depends(admin_only)): return [pub(x) for x in db.users.find({"role": "driver"})]

@app.put("/api/admin/users/{uid}")
def set_user(uid: str, p: UserSet, u=Depends(admin_only)):
    db.users.update_one({"_id": uid, "role": "driver"}, {"$set": {"active": p.active}}); bump(); return {"ok": True}

@app.delete("/api/admin/users/{uid}")
def del_user(uid: str, u=Depends(admin_only)):
    for b in list(db.bookings.find({"userId": uid, "status": "Booked"})):
        db.slots.update_one({"_id": b["slotId"]}, {"$set": {"status": "available", "updated": now()}})
        db.bookings.update_one({"_id": b["_id"]}, {"$set": {"status": "Cancelled", "cancelledBy": "admin"}})
    db.users.delete_one({"_id": uid, "role": "driver"}); bump(); return {"ok": True}

@app.put("/api/admin/slots/{sid}")
def set_slot(sid: str, p: SlotSet, u=Depends(admin_only)):
    s = db.slots.find_one({"_id": sid})
    if not s: raise HTTPException(404, "Slot not found")
    if p.status not in ("available", "occupied"): raise HTTPException(400, "Invalid status")
    if s["status"] == "reserved": raise HTTPException(409, "Slot is reserved by a driver. Cancel the booking first")
    db.slots.update_one({"_id": sid}, {"$set": {"status": p.status, "updated": now()}})
    if p.status == "available":
        db.bookings.update_many({"slotId": sid, "status": "Checked in"}, {"$set": {"status": "Completed"}})
    log(f"Admin set {sid} to {p.status}"); return {"ok": True}

@app.get("/api/activity")
def activity(u=Depends(admin_only)): return [{"msg": a["msg"], "time": a["time"]} for a in db.activity.find().sort("ts", -1).limit(15)]

def _entry():
    a = [s["_id"] for s in db.slots.find({"status": "available"})]
    if not a: return None
    sid = random.choice(a); db.slots.update_one({"_id": sid}, {"$set": {"status": "occupied", "updated": now()}})
    log(f"Vehicle entered {sid}"); return sid

def _exit():
    checked_slots = {b["slotId"] for b in db.bookings.find({"status": "Checked in"})}
    o = [s["_id"] for s in db.slots.find({"status": "occupied"}) if s["_id"] not in checked_slots]
    if not o: o = [s["_id"] for s in db.slots.find({"status": "occupied"})]
    if not o: return None
    sid = random.choice(o); db.slots.update_one({"_id": sid}, {"$set": {"status": "available", "updated": now()}})
    db.bookings.update_many({"slotId": sid, "status": "Checked in"}, {"$set": {"status": "Completed"}})
    log(f"Vehicle left {sid}"); return sid

def _loop():
    while sim["on"]:
        time.sleep(3)
        if not sim["on"]: break
        first, second = (_entry, _exit) if random.random() < 0.5 else (_exit, _entry)
        first() or second()

@app.get("/api/sim/status")
def sim_status(u=Depends(admin_only)): return {"running": sim["on"]}

@app.post("/api/sim/start")
def sim_start(u=Depends(admin_only)):
    if not sim["on"]: sim["on"] = True; threading.Thread(target=_loop, daemon=True).start(); log("Simulation started")
    return {"running": True}

@app.post("/api/sim/stop")
def sim_stop(u=Depends(admin_only)):
    if sim["on"]: sim["on"] = False; log("Simulation stopped")
    return {"running": False}

@app.post("/api/sim/entry")
def sim_entry(u=Depends(admin_only)):
    if not _entry(): raise HTTPException(409, "No available slots for entry")
    return {"ok": True}

@app.post("/api/sim/exit")
def sim_exit(u=Depends(admin_only)):
    if not _exit(): raise HTTPException(409, "No occupied slots to exit")
    return {"ok": True}

@app.post("/api/sim/reset")
def sim_reset(u=Depends(admin_only)):
    sim["on"] = False; seed_slots()
    db.bookings.update_many({"status": {"$in": ["Booked", "Checked in"]}}, {"$set": {"status": "Cancelled", "cancelledBy": "admin"}})
    log("Simulation reset"); return {"ok": True}

@app.get("/api/stream")
async def stream(u=Depends(current_user)):
    async def gen():
        last = -1
        while True:
            if version[0] != last: last = version[0]; yield f"data: {last}\n\n"
            else: yield ": ping\n\n"
            await asyncio.sleep(0.3)
    return StreamingResponse(gen(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})
