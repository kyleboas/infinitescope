"""infinitescope's data: Infinite Flight multiplayer traffic, ATC, ATIS and flight plans, from the Infinite Flight Live API (PublicApi v3, or a v2 API key).

Credentials (server side only), from systemd credentials (if-api-key, if-client-id, if-client-secret in
$CREDENTIALS_DIRECTORY, see deploy/) or else the environment:
    IF_API_KEY                         a Live API v2 key (Bearer header, https://api.infiniteflight.com/public/v2), or
    IF_CLIENT_ID / IF_CLIENT_SECRET    a PublicApi v3 Confidential client with server-to-server access (approved by IF)
    IF_RPM                             requests per minute to allow ourselves (default 25: under the free limit of 30;
                                       raise to ~90 if the account that owns the key has Pro, limit 100)

Infinite Flight's API usage rules (https://infiniteflight.com/guide/developer-reference/api-rules/usage-and-data-rules)
are built in here:
  - one in-memory cache per request, replaced on refresh, never written to disk or logged, and dropped
    50 minutes after it was fetched (the rule is 1 hour);
  - minimum intervals: sessions 10 min, flights 15 s, ATC, world status and (v3 only) all flights' plans 60 s, a flight's plan or route
    60 s and only when someone selects it (or, for a plan, at most every 10 min for a flight with no destination known,
    from what's left of the minute's budget), its logbook entry (user data) 5 min and only on selection,
    ATIS 60 s and only for the airport someone opens, reference data (aircraft and liveries) 60 min;
  - nothing is fetched unless a page asks for it, and the page stops asking after 15 minutes without
    user input, so polling stops when nobody is watching;
  - a 429 pauses every request for its Retry-After.
"""
import calendar
import functools
import gzip
import json
import math
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from scope.core import gc_brg, gc_nm
from scope.weather import Atis

API = os.environ.get("IF_API_BASE", "https://api.infiniteflight.com")   # override only for local tests
TOKEN_URL = API + "/auth/v2/connect/token"
UA = {"User-Agent": "infinitescope/1", "Accept": "application/json"}
PLAN_RETRY = 10 * 60          # a flight in view with no destination: its plan asked in the background at most this often
PLAN_AGAIN = 40 * 60          # a destination learned that way: asked again from this age, before LIVE_MAX_AGE drops it
FOCUS_S = 5 * 60              # an airport counts as picked this long after a page last asked for its ATIS (every 2 min)
TOWARD_NM, TOWARD_DEG, TOWARD_NEAR = 1500, 50, 60   # likely arrivals: this near and pointing this close to it, or right by it
LIVE_MAX_AGE = 50 * 60         # drop any cached live response this old, whether or not anyone asked again
WORLDS = {1: "casual", 2: "training", 3: "expert"}
FREQ = {0: "Ground", 1: "Tower", 2: "Unicom", 3: "Clearance", 4: "Approach", 5: "Departure", 6: "Center", 7: "ATIS"}
PILOT_STATES = {1: "away in flight", 2: "away, parked", 3: "app in background"}
PROC_TYPES = {0: "SID", 1: "STAR", 2: "approach", 3: "track"}
UUID = re.compile(r"[0-9a-fA-F-]{36}")


class ApiError(Exception):
    pass


def credential(name):
    """A secret from a systemd credential file (LoadCredential=<name>), else from the environment variable."""
    d = os.environ.get("CREDENTIALS_DIRECTORY")
    if d:
        try:
            with open(os.path.join(d, name), encoding="utf-8") as f:
                return f.read().strip()
        except OSError:
            pass
    return os.environ.get(name.upper().replace("-", "_"), "").strip()


class Client:
    """Authenticated GETs within a requests-per-minute budget (one sliding minute, shared by everything)."""

    def __init__(self):
        self.key = credential("if-api-key")
        self.cid = credential("if-client-id")
        self.secret = credential("if-client-secret")
        self.rpm = max(5, int(os.environ.get("IF_RPM", "25")))
        self.base = API + ("/public/v2" if self.key and not self.cid else "/public/v3")
        self.lock = threading.Lock()
        self.sent = []             # monotonic times of requests in the last minute
        self.paused_until = 0.0
        self.token, self.token_exp = None, 0.0
        self.last_error = ""

    @property
    def configured(self):
        return bool(self.key or (self.cid and self.secret))

    def auth(self):
        if self.cid and self.secret:
            if time.time() > self.token_exp - 120:   # one token for its whole 30 minutes, never one per request
                data = urllib.parse.urlencode({"grant_type": "client_credentials", "client_id": self.cid,
                                               "client_secret": self.secret}).encode()
                try:
                    with urllib.request.urlopen(urllib.request.Request(TOKEN_URL, data=data, headers=UA), timeout=15) as r:
                        j = json.load(r)
                except urllib.error.HTTPError as e:
                    try:
                        err = json.load(e).get("error", "")
                    except Exception:  # noqa: BLE001
                        err = ""
                    self.token_exp = time.time() + 300 - 120     # don't hammer the token endpoint: try again in 5 min
                    raise ApiError("not approved yet" if err == "unauthorized_client" else "bad client id or secret"
                                   if err == "invalid_client" else f"token endpoint said {e.code} {err}".strip())
                self.token, self.token_exp = j["access_token"], time.time() + int(j.get("expires_in", 1800))
            if not self.token:
                raise ApiError("no token")
            return {"Authorization": "Bearer " + self.token}
        return {"Authorization": "Bearer " + self.key}

    def budget(self, reserve):
        """take one request from the minute's budget, keeping `reserve` back for the flight lists"""
        with self.lock:
            now = time.monotonic()
            if now < self.paused_until:
                return False
            self.sent = [t for t in self.sent if now - t < 60]
            if len(self.sent) >= self.rpm - reserve:
                return False
            self.sent.append(now)
            return True

    def get(self, path, reserve=0):
        if not self.configured:
            raise ApiError("no API key")
        if not self.budget(reserve):
            raise ApiError("busy")
        try:
            req = urllib.request.Request(self.base + path, headers={**UA, **self.auth()})
            with urllib.request.urlopen(req, timeout=12) as r:
                d = json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 429:
                ra = (e.headers.get("Retry-After") or "60") if e.headers else "60"
                with self.lock:
                    self.paused_until = time.monotonic() + (int(ra) if ra.isdigit() else 60)
                raise ApiError("rate limited")
            if e.code == 401 and self.cid:
                self.token_exp = 0
            self.last_error = f"HTTP {e.code}"
            raise ApiError(self.last_error)
        except ApiError:
            raise
        except Exception as e:  # noqa: BLE001 - network trouble
            self.last_error = type(e).__name__
            raise ApiError(self.last_error)
        if not isinstance(d, dict) or d.get("errorCode") not in (0, None):
            code = d.get("errorCode") if isinstance(d, dict) else "?"
            raise ApiError({4: "API key not authorised", 5: "server not found", 6: "flight not found",
                            7: "no ATIS"}.get(code, f"error {code}"))
        self.last_error = ""
        return d.get("result")


class Cached:
    """one cached response per key, kept for `every` seconds; refreshed only when asked for after that.
    With `stale`, a value up to that old is still answered at once while a fresh one is fetched in the background,
    so the request that finds it due doesn't wait for Infinite Flight. Nothing older than `max_age` is ever answered,
    whenever the janitor next drops it (IF's rule: no response kept past an hour)."""

    def __init__(self, client, every, reserve=4, stale=0, max_age=None):
        self.c, self.every, self.reserve, self.stale = client, every, reserve, stale
        self.max_age = max_age or LIVE_MAX_AGE
        self.data = {}             # key -> (time.time() fetched, value)
        self.failed = {}           # key -> (time.time(), error) of the last failed fetch
        self.locks, self.lock = {}, threading.Lock()

    def hit(self, key):
        """(fetch time, value), or None when there's none, or it's past max_age"""
        h = self.data.get(key)
        return h if h and time.time() - h[0] < self.max_age else None

    def has(self, key):
        return self.hit(key) is not None

    def due(self, key):
        hit = self.hit(key)
        return not hit or time.time() - hit[0] >= self.every

    def get(self, key, path, convert=lambda x: x):
        with self.lock:
            lk = self.locks.setdefault(key, threading.Lock())
        hit = self.hit(key)
        if hit and self.every <= time.time() - hit[0] < self.stale:
            if lk.acquire(blocking=False):           # unless a fetch is already on its way
                def run():
                    try:
                        self.fetch(key, path, convert)
                    finally:
                        lk.release()
                threading.Thread(target=run, daemon=True).start()
            return hit[1], hit[0], ""
        with lk:
            return self.fetch(key, path, convert)

    def fetch(self, key, path, convert):
        """with the key's lock held: the cached value if still fresh, else a new one"""
        hit, now = self.hit(key), time.time()
        if hit and now - hit[0] < self.every:
            return hit[1], hit[0], ""
        f = self.failed.get(key)
        if f and now - f[0] < 2:                     # one that just failed (e.g. while this request waited on it): not again yet
            return (hit[1], hit[0], f[1]) if hit else (None, 0, f[1])
        try:
            v = convert(self.c.get(path, self.reserve))
        except ApiError as e:
            self.failed[key] = (time.time(), str(e))
            return (hit[1], hit[0], str(e)) if hit else (None, 0, str(e))
        self.failed.pop(key, None)
        self.data[key] = (time.time(), v)
        return v, self.data[key][0], ""

    def expire(self, max_age):
        with self.lock:
            now = time.time()
            for k in [k for k, v in self.data.items() if now - v[0] > max_age]:
                del self.data[k]
            for k in [k for k, v in self.failed.items() if now - v[0] > 60]:
                del self.failed[k]
            if len(self.locks) > 2000:
                self.locks.clear()


def parse_t(s):
    """'2020-10-02 00:46:19Z' (or ISO with T and fractions) -> unix seconds"""
    if not s:
        return 0.0
    try:
        return calendar.timegm(time.strptime(s[:19].replace("T", " "), "%Y-%m-%d %H:%M:%S"))
    except ValueError:
        return 0.0


# Infinite Flight aircraft names -> ICAO type designators for the scope's data blocks and list
TYPES = [(r"A-10", "A10"), (r"A220-100|A220-1", "BCS1"), (r"A220-300|A220", "BCS3"), (r"A318", "A318"), (r"A319", "A319"),
         (r"A320.*neo", "A20N"), (r"A320", "A320"), (r"A321.*neo", "A21N"), (r"A321", "A321"), (r"A330-200", "A332"),
         (r"A330-900|A330neo", "A339"), (r"A330", "A333"), (r"A340-600", "A346"), (r"A340", "A343"), (r"A350-1000", "A35K"),
         (r"A350", "A359"), (r"A380", "A388"), (r"717", "B712"), (r"737-700|737-7\b", "B737"), (r"737 MAX 8|737-8 MAX|MAX 8", "B38M"),
         (r"737-800|737-8", "B738"), (r"737-900|737-9", "B739"), (r"737-200", "B732"), (r"747-100", "B741"), (r"747-200", "B742"),
         (r"747SP", "B74S"), (r"747-400", "B744"), (r"747-8", "B748"), (r"757-200", "B752"), (r"757", "B752"),
         (r"767-300", "B763"), (r"767-200", "B762"), (r"767-400", "B764"), (r"777-200LR|777F", "B77L"), (r"777-200", "B772"),
         (r"777-300ER|777-300", "B77W"), (r"777X|777-9", "B779"), (r"787-8", "B788"), (r"787-9", "B789"), (r"787-10", "B78X"),
         (r"CRJ-?200", "CRJ2"), (r"CRJ-?700", "CRJ7"), (r"CRJ-?900", "CRJ9"), (r"CRJ-?1000", "CRJX"), (r"E175|E-175", "E175"),
         (r"E190|E-190", "E190"), (r"E195|E-195", "E195"), (r"Q400|Dash 8", "DH8D"), (r"ATR.?72", "AT76"), (r"ATR.?42", "AT45"),
         (r"172", "C172"), (r"208|Caravan", "C208"), (r"Citation X", "C750"), (r"Citation", "C25B"), (r"TBM", "TBM9"),
         (r"SR22", "SR22"), (r"XCub", "CUB"), (r"Cub", "J3"), (r"Concorde", "CONC"), (r"DC-10|KC-10", "DC10"), (r"MD-11", "MD11"),
         (r"MD-?8\d|MD-?90", "MD82"), (r"C-130|Hercules", "C130"), (r"C-17", "C17"), (r"F-14", "F14"), (r"F-16", "F16"),
         (r"F-18|F/A-18|Super Hornet", "F18S"), (r"F-22", "F22"), (r"F-35", "F35"), (r"Spitfire", "SPIT"), (r"B-?2\b|Spirit", "B2"),
         (r"P-38", "P38"), (r"E-?2 ?Hawkeye", "E2"), (r"Bell|407", "B407"), (r"H125|AS350", "AS50"), (r"Challenger 350", "CL35"),
         (r"Pilatus|PC-?12", "PC12"), (r"DA62", "DA62"), (r"DA42", "DA42"), (r"Decathlon", "BL8"), (r"Twin Otter|DHC-6", "DHC6")]


@functools.lru_cache(maxsize=2048)      # a few hundred aircraft names, each tried against all of TYPES once, not once per flight
def type_code(name):
    for pat, code in TYPES:
        if re.search(pat, name or "", re.I):
            return code
    return (name or "").split(" ")[-1][:4].upper()


def pointing(f, gs):
    """the direction to draw a flight in: its track, but stopped (2 kt or less, where the page doesn't move it on either)
    its heading, as Infinite Flight gives a parked aircraft's track as 0"""
    trk, head = f.get("track"), f.get("heading")
    return (head if head is not None and (trk is None or round(gs) <= 2) else trk) or 0


class Live:
    """Everything the page asks for, per Infinite Flight server (casual / training / expert)."""

    def __init__(self, airports):
        self.c = Client()
        self.airports = airports
        # stale: answered at once while a new one comes in the background (see Cached), so a page doesn't wait on them
        self.sessions = Cached(self.c, 600, reserve=0, stale=LIVE_MAX_AGE)
        # the flight lists get the whole budget. One up to 5 min old is answered at once while the next comes in (the page
        # has each answer's time, t, and allows for the whole list being that old), so after a quiet spell nobody waits on
        # Infinite Flight; older than that, the request waits for a new one
        self.flights = Cached(self.c, 15, reserve=0, stale=300)
        self.world = Cached(self.c, 60, stale=LIVE_MAX_AGE)
        self.atc = Cached(self.c, 60, stale=180)
        self.plans = Cached(self.c, 60)
        self.allplans = Cached(self.c, 60, stale=LIVE_MAX_AGE)  # every flight's plan, for origins and destinations (v3 only)
        self.allplans_off = 0.0                               # when that last failed: not asked again for 10 min
        self.plan_ends_seen = {}                              # flight -> (when, origin, destination) from a selected flight's plan
        # flights in view with no destination known (v2: no all-plans endpoint, and the world status leaves out Autopilot+
        # flights): their own plans, fetched in the background from what's left of the minute's budget (see want_plans)
        self.focus = {}                                       # (session, airport) -> when a page last had it picked
        self.plan_tried = {}                                  # flight -> when its plan was last asked in the background
        self.plan_sent = []                                   # times of those requests in the last minute
        self.plan_busy = threading.Lock()
        self.rwy_grid = None                                  # (lat, lon) degree cell -> airports with runways, built on first use
        self.routes = Cached(self.c, 60)
        self.atis = Cached(self.c, 60)
        self.logs = Cached(self.c, 300)                       # a flight's logbook entry: user data, 5 min minimum
        self.log_miss = {}                                    # (user, flight) -> when the API last had no entry (404): asked again after 5 min
        # reference data: asked at most once an hour, and kept no longer than that (an hour old, it's dropped and due at once)
        self.liveries = Cached(self.c, 3600, max_age=3600)
        # made once per flight list, so every request until the next list gets the same objects (and bytes, for an ETag):
        self.world_made = {}       # server key -> (list, fetch time, worldwide JSON, gzipped)
        self.world_lock = threading.Lock()
        self.areas = {}            # (server key, lat, lon, nm) -> (list, error, answer) of an area the page asked for
        threading.Thread(target=self.janitor, daemon=True).start()

    def janitor(self):
        while True:
            time.sleep(60)
            for c in (self.sessions, self.flights, self.world, self.atc, self.plans, self.allplans, self.routes, self.atis, self.logs):
                c.expire(LIVE_MAX_AGE)
            self.liveries.expire(3600)
            for k in [k for k, v in self.plan_ends_seen.items() if time.time() - v[0] > LIVE_MAX_AGE]:
                self.plan_ends_seen.pop(k, None)
            # kept well past PLAN_RETRY, so the ones asked longest ago go last (not first again, as if never asked)
            for k in [k for k, v in list(self.plan_tried.items()) if time.time() - v > LIVE_MAX_AGE]:
                self.plan_tried.pop(k, None)
            for k in [k for k, v in list(self.focus.items()) if time.time() - v > FOCUS_S]:
                self.focus.pop(k, None)
            for k in [k for k, v in list(self.world_made.items()) if time.time() - v[1] > LIVE_MAX_AGE]:
                self.world_made.pop(k, None)
            for k in [k for k, v in list(self.areas.items()) if time.time() - v[2]["t"] > LIVE_MAX_AGE]:
                self.areas.pop(k, None)

    # ---------------------------------------------------------------- servers
    def servers(self):
        v, t, err = self.sessions.get("s", "/sessions")
        out = []
        for s in v or []:
            key = WORLDS.get(s.get("worldType"))
            if key and not any(o["key"] == key for o in out):
                out.append({"key": key, "id": s["id"], "name": s.get("name") or key.title(), "users": s.get("userCount") or 0})
        out.sort(key=lambda o: ["casual", "training", "expert"].index(o["key"]))
        return out, err

    def session(self, key):
        srv, err = self.servers()
        s = next((o for o in srv if o["key"] == key), None) or next((o for o in srv if o["key"] == "expert"), None)
        return s, err

    def livery_names(self, wait=True):
        if not wait and not self.liveries.has("l"):
            return {}
        v, _, _ = self.liveries.get("l", "/aircraft/liveries",
                                    lambda r: {x["id"]: (x.get("aircraftName") or "", x.get("liveryName") or "") for x in r or []})
        return v or {}

    # ---------------------------------------------------------------- flights
    def status(self, s, wait=True):
        """world status: per-flight [origin, destination] from flight plans, and the open ATC frequencies.
        Without `wait`, only what's already cached (nothing waits on a fetch still on its way)"""
        def conv(r):
            orig, dest = {}, {}
            for ap in r or []:
                for f in ap.get("outboundFlights") or []:
                    orig[f] = ap["airportIcao"]
                for f in ap.get("inboundFlights") or []:
                    dest[f] = ap["airportIcao"]
            return {"orig": orig, "dest": dest}
        v = self.world.get(s["id"], f"/sessions/{s['id']}/world", conv)[0] if wait or self.world.has(s["id"]) else None
        v = v or {"orig": {}, "dest": {}}
        # a filed plan's first and last airports win: the world status leaves out some flights whose plan ends at the
        # airport (with AP+ on, for one); every flight's plan on v3, else the plans of flights someone has selected
        p = (self.plan_ends(s) if wait or self.allplans.has(s["id"]) else None) or {"orig": {}, "dest": {}}
        orig, dest = {**v["orig"], **p["orig"]}, {**v["dest"], **p["dest"]}
        for fid, (_, o, d) in list(self.plan_ends_seen.items()):
            if o:
                orig[fid] = o
            if d:
                dest[fid] = d
        return {"orig": orig, "dest": dest}

    def ends_of(self, pts):
        """(origin, destination) from a plan's fixes [name, lat, lon]: its first and final fixes, each when it's an airport.
        A plan that ends on an approach's fixes instead (as Autopilot+ flies it, e.g. ... KKE02 IGG03 IGG01 for Gatwick 26L)
        goes to the airport whose runway its last leg lines up with."""
        known = self.airports.by_id if self.airports else {}
        n = [((x[0] or "").strip().upper(), *x[1:3]) for x in pts if x and (x[0] or "").strip()]
        if len(n) < 2:
            return None, None
        o = n[0][0] if n[0][0] in known else None
        d = n[-1][0] if n[-1][0] in known else self.runway_ahead(n[-2][1:3], n[-1][1:3])
        return o, d

    def runway_ahead(self, a, b):
        """the airport whose runway the leg a -> b ([lat, lon] each) is lined up to land on, within 15 nm of b; else one
        within 3 nm of b"""
        if not self.airports or None in a or None in b or (abs(b[0]) < 1e-6 and abs(b[1]) < 1e-6):
            return None
        if self.rwy_grid is None:
            g = {}
            for ap in self.airports.all:
                if ap[9] and ap[8] in "LMS":
                    g.setdefault((math.floor(ap[5]), math.floor(ap[6])), []).append(ap)
            self.rwy_grid = g
        trk = gc_brg(a[0], a[1], b[0], b[1]) if gc_nm(a[0], a[1], b[0], b[1]) > 0.2 else None
        diff = lambda x, y: abs((x - y + 180) % 360 - 180)     # noqa: E731
        cy, cx = math.floor(b[0]), math.floor(b[1])
        kx = 1 if abs(b[0]) < 60 else 2
        best, near = None, None
        for y in (cy - 1, cy, cy + 1):
            for x in range(cx - kx, cx + kx + 1):
                for ap in self.rwy_grid.get((y, (x + 180) % 360 - 180), ()):
                    dap = gc_nm(b[0], b[1], ap[5], ap[6])
                    if dap > 25:
                        continue
                    if dap <= 3 and (near is None or dap < near[0]):
                        near = (dap, ap[0])
                    if trk is None:
                        continue
                    for r in ap[9]:
                        for t, f in (((r[2], r[3]), (r[4], r[5])), ((r[4], r[5]), (r[2], r[3]))):   # land at t, rolling toward f
                            if diff(gc_brg(t[0], t[1], f[0], f[1]), trk) > 30:
                                continue
                            dt = gc_nm(b[0], b[1], t[0], t[1])
                            off = math.radians(gc_brg(b[0], b[1], t[0], t[1]) - trk) if dt > 0.05 else 0.0
                            along, cross = dt * math.cos(off), abs(dt * math.sin(off))
                            if -1 < along < 15 and cross < 1.5 + along * 0.1:
                                score = along + 4 * cross
                                if best is None or score < best[0]:
                                    best = (score, ap[0])
        return best[1] if best else near[1] if near else None

    @staticmethod
    def plan_fixes(fp):
        """a plan's fixes [name, lat, lon], procedures' fixes included, and those with no position (an Autopilot+ plan's
        final fix, its destination airport, can have none)"""
        out = []

        def walk(items):
            for it in items or []:
                if it.get("children"):
                    walk(it["children"])
                else:
                    loc = it.get("location") or {}
                    out.append([it.get("identifier") or it.get("name") or "", loc.get("latitude"), loc.get("longitude")])
        walk((fp or {}).get("flightPlanItems"))
        return out or [[w, None, None] for w in (fp or {}).get("waypoints") or [] if isinstance(w, str)]

    def plan_ends(self, s):
        """per-flight origin and destination from every flight's filed plan (GET /sessions/{id}/flightplans: v3 only, v2 says 404)"""
        if not self.c.base.endswith("/v3") or time.time() < self.allplans_off:
            return None

        def conv(r):
            orig, dest = {}, {}
            for fp in r or []:
                fid = fp.get("flightId")
                o, d = self.ends_of(self.plan_fixes(fp))
                if fid and o:
                    orig[fid] = o
                if fid and d:
                    dest[fid] = d
            return {"orig": orig, "dest": dest}
        v, _, err = self.allplans.get(s["id"], f"/sessions/{s['id']}/flightplans", conv)
        if v is None and err.startswith("HTTP"):
            self.allplans_off = time.time() + 600
        return v

    def flight_list(self, key):
        """(server, converted list, fetch time, error)"""
        s, err = self.session(key)
        if not s:
            return None, [], 0, err or "no servers"
        # nothing yet for what a list is converted with (just started, or nobody's looked in 50 min): fetch it alongside
        # the list rather than one after another once the list is in. convert() doesn't wait on them: the globe's dots need
        # none of it, so a list that comes first goes out without liveries or origins and destinations, and the next
        # list (15 s on) has them
        if self.flights.due(s["id"]):
            for c, k, fn in ((self.liveries, "l", self.livery_names), (self.world, s["id"], lambda: self.status(s)),
                             (self.allplans, s["id"], lambda: self.plan_ends(s))):
                if not c.has(k):
                    threading.Thread(target=fn, daemon=True).start()
        # converted as it comes in, by whichever thread fetched it (the background one, for a list that was due), once per list
        acs, t, err = self.flights.get(s["id"], f"/sessions/{s['id']}/flights", lambda raw: self.convert(s, raw, time.time()))
        if acs is None:
            return s, [], 0, err
        return s, acs, t, err

    def route_of(self, st, fid):
        o, d = st["orig"].get(fid), st["dest"].get(fid)
        if not o and not d:
            return None
        ao, ad = self.airports.by_id.get(o or ""), self.airports.by_id.get(d or "")
        return [o or "", ao[5] if ao else None, ao[6] if ao else None, d or "", ad[5] if ad else None, ad[6] if ad else None]

    def convert(self, s, raw, t):
        names, st = self.livery_names(wait=False), self.status(s, wait=False)
        out = []
        for f in raw:
            lat, lon = f.get("latitude"), f.get("longitude")
            if lat is None or lon is None:
                continue
            gs, alt = f.get("speed") or 0, f.get("altitude") or 0
            ground = gs < 45 and abs(f.get("verticalSpeed") or 0) < 300
            ac, liv = names.get(f.get("liveryId"), ("", ""))
            out.append({"id": f["flightId"], "cs": (f.get("callsign") or "").strip() or "----", "lat": round(lat, 5), "lon": round(lon, 5),
                        "alt": int(alt), "gs": round(gs), "hdg": round(pointing(f, gs), 1),
                        "vs": int(f.get("verticalSpeed") or 0), "ts": parse_t(f.get("lastReport")) or t, "ground": ground, "air": not ground,
                        "type": type_code(ac), "acName": ac, "livery": liv, "user": f.get("username") or "",
                        "vo": f.get("virtualOrganization") or "", "away": (f.get("pilotState") or 0) != 0,
                        "state": PILOT_STATES.get(f.get("pilotState") or 0, ""), "uid": f.get("userId") or "",
                        "head": round(f.get("heading") or 0),
                        "route": self.route_of(st, f["flightId"]), "reg": "", "sq": "", "emer": "", "hex": "", "cat": ""})
        return out

    def area(self, key, lat, lon, nm):
        s, acs, t, err = self.flight_list(key)
        if not self.c.configured:
            err = "no API key"
        # the page asks for areas on a grid: the same one again on the same list is the same answer object (the server
        # then encodes it once)
        ak = (s and s["key"], lat, lon, nm)
        hit = self.areas.get(ak)
        if hit and hit[0] is acs and hit[1] == err:
            return hit[2]
        dlat = nm / 60 + 0.1
        out = []
        for a in acs:
            if abs(a["lat"] - lat) > dlat:
                continue
            d = gc_nm(lat, lon, a["lat"], a["lon"])
            if d <= nm:
                out.append({**{k: v for k, v in a.items() if k != "uid"}, "dist": round(d, 1)})
        if s:
            self.want_plans(s, out, acs)
        ans = {"ok": bool(t) and not err, "err": err, "t": t, "src": "Infinite Flight Live API", "srv": s and {k: s[k] for k in ("key", "name", "users")},
               "center": [round(lat, 3), round(lon, 3)], "nm": round(nm), "aircraft": out}
        if acs:
            if len(self.areas) > 1000:
                self.areas.clear()
            self.areas[ak] = (acs, err, ans)
        return ans

    def everywhere(self, key):
        """(JSON, gzipped) of every flight on the server: made once per flight list, so each request until the next list
        gets the same bytes"""
        s, acs, t, err = self.flight_list(key)
        if s:
            self.want_plans(s, [], acs)
        k = s and s["key"]
        with self.world_lock:                        # requests that come in together wait for one to make it
            hit = self.world_made.get(k)
            if hit and hit[0] is acs:
                return hit[2], hit[3]
            # then each flight's origin and destination ('' when not known), so a zoomed-out ARR / DEP view picks out
            # an airport's arrivals and departures however far away
            ac = [[a["id"], a["lat"], a["lon"], round(a["hdg"]), a["gs"], round(a["alt"] / 100), int(a["ts"]), a["cs"], 1 if a["ground"] else 0,
                   (a["route"] or ("", 0, 0, ""))[0], (a["route"] or ("", 0, 0, ""))[3]] for a in acs]
            body = json.dumps({"ok": bool(t), "t": t, "every": 15, "src": "Infinite Flight", "ac": ac, "est": []}, separators=(",", ":")).encode()
            gz = gzip.compress(body, 5)
            if acs:
                self.world_made[k] = (acs, t, body, gz)
            return body, gz

    # ---------------------------------------------------------------- ATC, ATIS, one flight
    def atc_list(self, key):
        s, err = self.session(key)
        if not s:
            return {"ok": False, "err": err, "atc": []}

        def conv(r):
            return [{"icao": x.get("airportName") or "", "type": FREQ.get(x.get("type"), "ATC"), "user": x.get("username") or "",
                     "lat": x.get("latitude"), "lon": x.get("longitude"), "since": parse_t(x.get("startTime"))} for x in r or []]
        v, t, err = self.atc.get(s["id"], f"/sessions/{s['id']}/atc", conv)
        return {"ok": v is not None, "err": err, "t": t, "atc": v or [], "airports": self.atc_airports(s, v or [])}

    def atc_airports(self, s, atc):
        """the airports with ATC open, each with its inbound flights (by filed flight plan), nearest first"""
        staffed = {}
        for f in atc:
            if f["type"] != "Center" and f["icao"]:
                staffed.setdefault(f["icao"].upper(), []).append(f["type"])
        if not staffed:
            return []
        dest = self.status(s)["dest"]
        _, acs, _, _ = self.flight_list(s["key"])
        inb = {}
        for a in acs:
            d = (dest.get(a["id"]) or "").upper()
            if d in staffed:
                inb.setdefault(d, []).append(a)
        out = []
        for icao, types in staffed.items():
            ap = self.airports.by_id.get(icao)
            rows = []
            for a in inb.get(icao, []):
                rows.append({"id": a["id"], "cs": a["cs"], "type": a["type"], "alt": a["alt"], "gs": a["gs"], "ground": a["ground"],
                             "lat": a["lat"], "lon": a["lon"], "nm": round(gc_nm(ap[5], ap[6], a["lat"], a["lon"])) if ap else None})
            rows.sort(key=lambda r: r["nm"] if r["nm"] is not None else 1e9)
            out.append({"icao": icao, "ap": ap[:9] if ap else None, "atc": sorted(set(types), key=types.index), "inbound": rows})
        out.sort(key=lambda o: (-len(o["inbound"]), o["icao"]))
        return out

    def airport_atis(self, key, icao):
        s, _ = self.session(key)
        if not s or not re.fullmatch(r"[A-Z0-9]{3,4}", icao):
            return None
        if self.airports and icao in self.airports.by_id:
            self.focus[(s["id"], icao)] = time.time()    # the airport this page has picked
        v, _, err = self.atis.get((s["id"], icao), f"/sessions/{s['id']}/airport/{icao}/atis")
        return v if isinstance(v, str) else None

    @staticmethod
    def plan_conv(r):
        pts, procs = [], []

        def walk(items, proc):
            for it in items or []:
                if it.get("children"):
                    procs.append([it.get("name") or it.get("identifier") or "", PROC_TYPES.get(it.get("type"), "procedure")])
                    walk(it["children"], it.get("name") or proc)
                    continue
                loc = it.get("location") or {}
                la, lo = loc.get("latitude"), loc.get("longitude")
                if la is None or lo is None or (abs(la) < 1e-6 and abs(lo) < 1e-6):
                    continue
                pts.append([it.get("name") or it.get("identifier") or "", round(la, 5), round(lo, 5), it.get("altitude", -1), proc or ""])
        walk((r or {}).get("flightPlanItems"), "")
        alts = [p[3] for p in pts if isinstance(p[3], (int, float)) and p[3] > 0]
        return {"ifr": (r or {}).get("flightPlanType") == 1, "pts": pts, "procs": procs,
                "cruise": max(alts) if alts else None, "updated": parse_t((r or {}).get("lastUpdate"))}

    def plan_of(self, s, fid):
        """(a flight's plan, error), its origin and destination kept for the flight lists (plan_ends_seen)"""
        p, _, perr = self.plans.get((s["id"], fid), f"/sessions/{s['id']}/flights/{fid}/flightplan",
                                    lambda r: (self.note_ends(fid, r), self.plan_conv(r))[1])
        return p, perr

    def note_ends(self, fid, r):
        """keep the origin and destination of a flight's plan (as it came from the API) for the flight lists"""
        fx = self.plan_fixes(r)
        if fx:
            o, d = self.ends_of(fx)
            if o or d:
                if len(self.plan_ends_seen) > 5000:
                    self.plan_ends_seen.clear()
                self.plan_ends_seen[fid] = (time.time(), o, d)

    @staticmethod
    def toward(a, picked):
        """how far (nm) a flight is from the nearest of these airports that it looks to be going to, else None"""
        best = None
        for ap in picked:
            d = gc_nm(a["lat"], a["lon"], ap[5], ap[6])
            if d > TOWARD_NM or (best is not None and d >= best):
                continue
            if d <= TOWARD_NEAR or abs((a["hdg"] - gc_brg(a["lat"], a["lon"], ap[5], ap[6]) + 180) % 360 - 180) <= TOWARD_DEG:
                best = d
        return best

    def want_plans(self, s, near, acs):
        """Airborne flights with no destination known (Autopilot+ ones, mostly: the world status leaves them out of its
        inbound lists, and v2 has no all-plans endpoint): their own plans, in the background, so they show as arrivals at
        the airport their plan ends at, however far out. First those that look to be arriving at an airport a page has picked,
        nearest first, so its arrivals are complete within minutes; then those in the area a page asked for (`near`), nearest first,
        then the rest of the server's (`acs`), the ones asked longest ago first. Only from what the minute's budget has
        left after `reserve` (the flight lists, world status and ATC come first), at most half of it, and each flight's
        plan at most every 10 min; the destination shows from the next flight list on."""
        if not self.c.configured or self.plan_busy.locked():
            return
        now = time.time()
        if self.c.base.endswith("/v3") and now >= self.allplans_off and self.allplans.has(s["id"]):
            return                                   # every flight's plan is there already
        most = max(2, self.c.rpm // 2)
        if sum(now - x < 60 for x in self.plan_sent) >= most:
            return

        def aging(fid):
            e = self.plan_ends_seen.get(fid)
            return e is not None and now - e[0] > PLAN_AGAIN

        def unknown(xs):
            return [a for a in xs if not a["ground"] and (not (a["route"] and a["route"][3]) or aging(a["id"]))
                    and now - self.plan_tried.get(a["id"], 0) > PLAN_RETRY]
        picked = [self.airports.by_id[i] for (sid, i), t in list(self.focus.items()) if sid == s["id"] and now - t <= FOCUS_S]
        arr = [(d, a) for d, a in ((self.toward(a, picked), a) for a in unknown(acs)) if d is not None] if picked else []
        want = [a for _, a in sorted(arr, key=lambda x: x[0])]
        first = {a["id"] for a in want}
        want += sorted((a for a in unknown(near) if a["id"] not in first), key=lambda a: a.get("dist", 0))
        if len(want) < 8:
            ids = {a["id"] for a in want}
            want += sorted((a for a in unknown(acs) if a["id"] not in ids), key=lambda a: self.plan_tried.get(a["id"], 0))[:8 - len(want)]
        if not want:
            return

        def run():
            try:
                for a in want[:8]:
                    t = time.time()
                    self.plan_sent = [x for x in self.plan_sent if t - x < 60]
                    if len(self.plan_sent) >= most:
                        return
                    try:
                        r = self.c.get(f"/sessions/{s['id']}/flights/{a['id']}/flightplan", reserve=max(8, self.c.rpm // 3))
                    except ApiError as e:
                        if str(e) in ("busy", "rate limited"):
                            return
                        r = None
                    self.plan_sent.append(t)
                    # no plan filed (HTTP 400): not asked again for twice as long, leaving more of the budget for the rest
                    self.plan_tried[a["id"]] = t + (PLAN_RETRY if r is None else 0)
                    if r is not None:
                        self.note_ends(a["id"], r)
            finally:
                self.plan_busy.release()
        if self.plan_busy.acquire(blocking=False):
            threading.Thread(target=run, daemon=True).start()

    def flight(self, key, fid):
        s, _ = self.session(key)
        if not s or not UUID.fullmatch(fid):
            return {"ok": False}
        p, perr = self.plan_of(s, fid)
        out = {"ok": True, "plan": p, "planErr": perr, **self.logbook(key, fid)}
        if s["key"] in ("expert", "training"):      # IF keeps flown routes only on these two
            r, _, rerr = self.routes.get((s["id"], fid), f"/sessions/{s['id']}/flights/{fid}/route",
                                         lambda r: [[round(x["latitude"], 4), round(x["longitude"], 4), round(x.get("altitude") or 0),
                                                     round(x.get("groundSpeed") or 0), parse_t(x.get("date"))] for x in r or []])
            out["track"], out["trackErr"] = r, rerr
        return out


    # ---------------------------------------------------------------- one flight's logbook entry
    def logbook(self, key, fid):
        """{"log": the flight's entry in its pilot's logbook (GET /users/{userId}/flights/{flightId}), "logErr": why not}"""
        _, acs, _, _ = self.flight_list(key)
        a = next((x for x in acs if x["id"] == fid), None)
        if not a or not UUID.fullmatch(a["uid"]):
            return {"log": None, "logErr": "flight not in the list"}

        def conv(f):
            f = f or {}
            ls = (f.get("landingStats") or [])[-1:] or [{}]
            l = ls[0]
            return {"min": f.get("totalTime"), "day": f.get("dayTime"), "night": f.get("nightTime"), "landings": f.get("landingCount"),
                    "fuel": f.get("fuelUsedKg"), "xp": f.get("xp"), "from": f.get("originAirport") or "", "to": f.get("destinationAirport") or "",
                    "since": parse_t(f.get("created")),
                    "viol": [[v.get("level"), v.get("type") or v.get("description") or ""] for v in f.get("violations") or []],
                    "landing": {"g": l.get("maxGForce"), "vs": l.get("verticalSpeed"), "ias": l.get("indicatedAirspeed"),
                                "cl": l.get("centerlineDistance"), "tdz": l.get("distanceFrom1kftMarker"), "roll": l.get("groundRollDistance"),
                                "t": parse_t(l.get("timestamp"))} if l else None}
        k = (a["uid"], fid)
        if time.time() - self.log_miss.get(k, 0) < 300:
            return {"log": None, "logErr": "no logbook entry"}
        v, _, err = self.logs.get(k, f"/users/{a['uid']}/flights/{fid}", conv)
        if v is None and err.startswith("HTTP 404"):
            if len(self.log_miss) > 5000:
                self.log_miss.clear()
            self.log_miss[k] = time.time()
        return {"log": v, "logErr": err}


class RealWx(Atis):
    """the real METAR, and the real FAA D-ATIS (shown only when Infinite Flight has no ATIS open there)"""
    UA = {"User-Agent": "infinitescope/1 (infinitescope.kyleboas.com)"}


class Traffic:
    def __init__(self, live):
        self.live = live

    def get(self, lat, lon, nm, server=""):
        return self.live.area(server, lat, lon, nm)


class World:
    def __init__(self, live):
        self.live = live

    def get(self, server=""):
        return self.live.everywhere(server)


class IFAtis:
    def __init__(self, live):
        self.live, self.real = live, RealWx()

    def get(self, ident, server=""):
        """Infinite Flight's ATIS; with none open, the real airport's D-ATIS (type real-arr, real-dep, real-combined),
        so the card still picks the runways in use and their procedures, as livescope does"""
        d = self.real.get(ident)
        txt = self.live.airport_atis(server, ident.upper())
        if txt:
            return {**d, "atis": [{"type": "if", "code": "", "text": txt, "time": ""}]}
        return {**d, "atis": [{**x, "type": "real-" + (x["type"] or "combined")} for x in d["atis"]]}


def endpoints(live):
    """/api/live/<name> handlers: each gets s(key, maxlen) for query strings"""
    def servers(s):
        v, err = live.servers()
        return {"ok": bool(v), "err": err if live.c.configured else "no API key", "servers": v}
    return {"servers": servers,
            "atc": lambda s: live.atc_list(s("srv", 10)),
            "flight": lambda s: live.flight(s("srv", 10), s("id", 40))}
