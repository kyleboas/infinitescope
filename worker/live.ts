// infinitescope's data on Cloudflare Workers: infinite_flight.py in TypeScript, the same answers, run in one Durable
// Object (IFLive) so there is still exactly one cache and one requests-per-minute budget for everyone, as on a server.
//
// Infinite Flight's API usage rules (https://infiniteflight.com/guide/developer-reference/api-rules/usage-and-data-rules)
// are built in as in infinite_flight.py (see its docstring):
//   - the responses live only in this object's memory, replaced on refresh, never written to storage, Cloudflare's
//     cache or a log, and dropped 50 minutes after they were fetched (the rule is 1 hour). Cloudflare drops the whole
//     object, memory and all, soon after the last request;
//   - the same minimum intervals, the same budget (IF_RPM, default 25), nothing fetched unless a page asks, and a 429
//     pauses every request for its Retry-After.
// Requests to the API say cache: "no-store" (Cloudflare's cache never sees them either).
// Credentials are Worker secrets: IF_API_KEY (a v2 key), or IF_CLIENT_ID and IF_CLIENT_SECRET (PublicApi v3).
import { DurableObject } from "cloudflare:workers";
import { type Ap, type ApFull, Data, gcBrg, gcNm, pyRound } from "../../scope/worker/src";

const PLAN_RETRY = 10 * 60;        // a flight in view with no destination: its plan asked in the background at most this often
const PLAN_AGAIN = 40 * 60;        // a destination learned that way: asked again from this age, before LIVE_MAX_AGE drops it
const FOCUS_S = 5 * 60;            // an airport counts as picked this long after a page last asked for its ATIS (every 2 min)
const TOWARD_NM = 1500, TOWARD_DEG = 50, TOWARD_NEAR = 60;   // likely arrivals: this near and pointing this close to it, or right by it
const LIVE_MAX_AGE = 50 * 60;      // drop any cached live response this old, whether or not anyone asked again
const WORLDS: Record<number, string> = { 1: "casual", 2: "training", 3: "expert" };
const FREQ: Record<number, string> = { 0: "Ground", 1: "Tower", 2: "Unicom", 3: "Clearance", 4: "Approach", 5: "Departure", 6: "Center", 7: "ATIS" };
const PILOT_STATES: Record<number, string> = { 1: "away in flight", 2: "away, parked", 3: "app in background" };
const PROC_TYPES: Record<number, string> = { 0: "SID", 1: "STAR", 2: "approach", 3: "track" };
const UUID = /^[0-9a-fA-F-]{36}$/;
const UA = { "User-Agent": "infinitescope/1", Accept: "application/json" };
const now = () => Date.now() / 1000;
const NO_STORE = { cache: "no-store" } as RequestInit;     // (workers-types doesn't list it; the runtime has it)

export interface IFEnv {
  ASSETS: Fetcher;
  IF_API_KEY?: string;
  IF_CLIENT_ID?: string;
  IF_CLIENT_SECRET?: string;
  IF_RPM?: string;
  IF_API_BASE?: string;            // only for local tests against a stand-in API
}

class ApiError extends Error {}

/** Authenticated GETs within a requests-per-minute budget (one sliding minute, shared by everything) */
class Client {
  key: string; cid: string; secret: string; rpm: number; base: string; tokenUrl: string;
  sent: number[] = []; pausedUntil = 0; token: string | null = null; tokenExp = 0; lastError = "";
  private tokenP?: Promise<void>;

  constructor(env: IFEnv) {
    const api = env.IF_API_BASE || "https://api.infiniteflight.com";
    this.key = (env.IF_API_KEY || "").trim();
    this.cid = (env.IF_CLIENT_ID || "").trim();
    this.secret = (env.IF_CLIENT_SECRET || "").trim();
    this.rpm = Math.max(5, parseInt(env.IF_RPM || "25") || 25);
    this.base = api + (this.key && !this.cid ? "/public/v2" : "/public/v3");
    this.tokenUrl = api + "/auth/v2/connect/token";
  }

  get configured() { return !!(this.key || (this.cid && this.secret)); }

  private async auth(): Promise<Record<string, string>> {
    if (this.cid && this.secret) {
      if (now() > this.tokenExp - 120) {          // one token for its whole 30 minutes, never one per request
        this.tokenP ??= this.newToken().finally(() => { this.tokenP = undefined; });
        await this.tokenP;
      }
      if (!this.token) throw new ApiError("no token");
      return { Authorization: "Bearer " + this.token };
    }
    return { Authorization: "Bearer " + this.key };
  }

  private async newToken() {
    const r = await fetch(this.tokenUrl, {
      method: "POST", headers: { ...UA, "Content-Type": "application/x-www-form-urlencoded" }, ...NO_STORE,
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: this.cid, client_secret: this.secret }),
    });
    if (!r.ok) {
      const err = ((await r.json().catch(() => ({}))) as any).error || "";
      this.tokenExp = now() + 300 - 120;          // don't hammer the token endpoint: try again in 5 min
      throw new ApiError(err === "unauthorized_client" ? "not approved yet" : err === "invalid_client" ? "bad client id or secret"
        : `token endpoint said ${r.status} ${err}`.trim());
    }
    const j: any = await r.json();
    this.token = j.access_token;
    this.tokenExp = now() + (parseInt(j.expires_in) || 1800);
  }

  /** take one request from the minute's budget, keeping `reserve` back for the flight lists */
  budget(reserve: number): boolean {
    const t = Date.now() / 1000;
    if (t < this.pausedUntil) return false;
    this.sent = this.sent.filter(x => t - x < 60);
    if (this.sent.length >= this.rpm - reserve) return false;
    this.sent.push(t);
    return true;
  }

  async get(path: string, reserve = 0): Promise<any> {
    if (!this.configured) throw new ApiError("no API key");
    if (!this.budget(reserve)) throw new ApiError("busy");
    let d: any;
    try {
      const r = await fetch(this.base + path, { headers: { ...UA, ...(await this.auth()) }, ...NO_STORE, signal: AbortSignal.timeout(12000) });
      if (!r.ok) {
        if (r.status === 429) {
          const ra = r.headers.get("Retry-After") || "60";
          this.pausedUntil = now() + (/^\d+$/.test(ra) ? parseInt(ra) : 60);
          throw new ApiError("rate limited");
        }
        if (r.status === 401 && this.cid) this.tokenExp = 0;
        this.lastError = `HTTP ${r.status}`;
        throw new ApiError(this.lastError);
      }
      d = await r.json();
    } catch (e) {
      if (e instanceof ApiError) throw e;
      this.lastError = (e as Error)?.name || "Error";      // network trouble
      throw new ApiError(this.lastError);
    }
    if (!d || typeof d !== "object" || Array.isArray(d) || (d.errorCode !== 0 && d.errorCode != null)) {
      const code = d && typeof d === "object" ? d.errorCode : "?";
      throw new ApiError(({ 4: "API key not authorised", 5: "server not found", 6: "flight not found", 7: "no ATIS" } as Record<string, string>)[code]
        || `error ${code}`);
    }
    this.lastError = "";
    return d.result;
  }
}

type Got<V> = [V | null, number, string];

/** one cached response per key, kept for `every` seconds; refreshed only when asked for after that. With `stale`, a
 *  value up to that old is still answered at once while a fresh one is fetched behind it. Nothing older than
 *  `maxAge` is ever answered (IF's rule: no response kept past an hour). */
class Cached<V> {
  data = new Map<string, [number, V]>();
  failed = new Map<string, [number, string]>();
  private busy = new Map<string, Promise<Got<V>>>();

  constructor(private c: Client, private every: number, private reserve = 4, private stale = 0, private maxAge = LIVE_MAX_AGE) {}

  hit(key: string): [number, V] | null {
    const h = this.data.get(key);
    return h && now() - h[0] < this.maxAge ? h : null;
  }
  has(key: string) { return this.hit(key) !== null; }
  due(key: string) { const h = this.hit(key); return !h || now() - h[0] >= this.every; }

  async get(key: string, path: string, convert: (r: any) => V | Promise<V> = x => x): Promise<Got<V>> {
    const hit = this.hit(key);
    if (hit && this.every <= now() - hit[0] && now() - hit[0] < this.stale) {
      if (!this.busy.has(key)) this.run(key, path, convert);   // behind this answer, unless one is already on its way
      return [hit[1], hit[0], ""];
    }
    while (this.busy.has(key)) await this.busy.get(key)!.catch(() => {});
    return this.run(key, path, convert);
  }

  private run(key: string, path: string, convert: (r: any) => V | Promise<V>): Promise<Got<V>> {
    const p = this.fetch(key, path, convert).finally(() => this.busy.delete(key));
    this.busy.set(key, p);
    return p;
  }

  private async fetch(key: string, path: string, convert: (r: any) => V | Promise<V>): Promise<Got<V>> {
    const hit = this.hit(key), t = now();
    if (hit && t - hit[0] < this.every) return [hit[1], hit[0], ""];
    const f = this.failed.get(key);
    if (f && t - f[0] < 2) return hit ? [hit[1], hit[0], f[1]] : [null, 0, f[1]];   // one that just failed: not again yet
    let v: V;
    try {
      v = await convert(await this.c.get(path, this.reserve));
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      this.failed.set(key, [now(), e.message]);
      return hit ? [hit[1], hit[0], e.message] : [null, 0, e.message];
    }
    this.failed.delete(key);
    const got: [number, V] = [now(), v];
    this.data.set(key, got);
    return [v, got[0], ""];
  }

  expire(maxAge: number) {
    const t = now();
    for (const [k, v] of this.data) if (t - v[0] > maxAge) this.data.delete(k);
    for (const [k, v] of this.failed) if (t - v[0] > 60) this.failed.delete(k);
  }
}

/** '2020-10-02 00:46:19Z' (or ISO with T and fractions) -> unix seconds */
function parseT(s: string | null | undefined): number {
  if (!s) return 0;
  const t = Date.parse(s.slice(0, 19).replace(" ", "T") + "Z");
  return Number.isFinite(t) ? t / 1000 : 0;
}

// Infinite Flight aircraft names -> ICAO type designators for the scope's data blocks and list
const TYPES: [RegExp, string][] = ([
  ["A-10", "A10"], ["A220-100|A220-1", "BCS1"], ["A220-300|A220", "BCS3"], ["A318", "A318"], ["A319", "A319"],
  ["A320.*neo", "A20N"], ["A320", "A320"], ["A321.*neo", "A21N"], ["A321", "A321"], ["A330-200", "A332"],
  ["A330-900|A330neo", "A339"], ["A330", "A333"], ["A340-600", "A346"], ["A340", "A343"], ["A350-1000", "A35K"],
  ["A350", "A359"], ["A380", "A388"], ["717", "B712"], ["737-700|737-7\\b", "B737"], ["737 MAX 8|737-8 MAX|MAX 8", "B38M"],
  ["737-800|737-8", "B738"], ["737-900|737-9", "B739"], ["737-200", "B732"], ["747-100", "B741"], ["747-200", "B742"],
  ["747SP", "B74S"], ["747-400", "B744"], ["747-8", "B748"], ["757-200", "B752"], ["757", "B752"],
  ["767-300", "B763"], ["767-200", "B762"], ["767-400", "B764"], ["777-200LR|777F", "B77L"], ["777-200", "B772"],
  ["777-300ER|777-300", "B77W"], ["777X|777-9", "B779"], ["787-8", "B788"], ["787-9", "B789"], ["787-10", "B78X"],
  ["CRJ-?200", "CRJ2"], ["CRJ-?700", "CRJ7"], ["CRJ-?900", "CRJ9"], ["CRJ-?1000", "CRJX"], ["E175|E-175", "E175"],
  ["E190|E-190", "E190"], ["E195|E-195", "E195"], ["Q400|Dash 8", "DH8D"], ["ATR.?72", "AT76"], ["ATR.?42", "AT45"],
  ["172", "C172"], ["208|Caravan", "C208"], ["Citation X", "C750"], ["Citation", "C25B"], ["TBM", "TBM9"],
  ["SR22", "SR22"], ["XCub", "CUB"], ["Cub", "J3"], ["Concorde", "CONC"], ["DC-10|KC-10", "DC10"], ["MD-11", "MD11"],
  ["MD-?8\\d|MD-?90", "MD82"], ["C-130|Hercules", "C130"], ["C-17", "C17"], ["F-14", "F14"], ["F-16", "F16"],
  ["F-18|F/A-18|Super Hornet", "F18S"], ["F-22", "F22"], ["F-35", "F35"], ["Spitfire", "SPIT"], ["B-?2\\b|Spirit", "B2"],
  ["P-38", "P38"], ["E-?2 ?Hawkeye", "E2"], ["Bell|407", "B407"], ["H125|AS350", "AS50"], ["Challenger 350", "CL35"],
  ["Pilatus|PC-?12", "PC12"], ["DA62", "DA62"], ["DA42", "DA42"], ["Decathlon", "BL8"], ["Twin Otter|DHC-6", "DHC6"],
] as [string, string][]).map(([p, c]) => [new RegExp(p, "i"), c]);

const typeCodes = new Map<string, string>();
function typeCode(name: string): string {
  let c = typeCodes.get(name);
  if (c === undefined) {
    c = TYPES.find(([re]) => re.test(name || ""))?.[1] ?? (name || "").split(" ").pop()!.slice(0, 4).toUpperCase();
    if (typeCodes.size > 2048) typeCodes.clear();
    typeCodes.set(name, c);
  }
  return c;
}

type Srv = { key: string; id: string; name: string; users: number };
type Ends = { orig: Record<string, string>; dest: Record<string, string> };
type Ac = Record<string, any>;
const pymod = (a: number, n: number) => ((a % n) + n) % n;

/** Everything the page asks for, per Infinite Flight server (casual / training / expert) */
export class Live {
  c: Client;
  // stale: answered at once while a new one comes in behind it, so a page doesn't wait on them
  sessions: Cached<any[]>;
  // the flight lists get the whole budget; one up to 5 min old is answered at once while the next comes in
  flights: Cached<Ac[]>;
  world: Cached<Ends>;
  atc: Cached<any[]>;
  plans: Cached<any>;
  allplans: Cached<Ends>;                // every flight's plan, for origins and destinations (v3 only)
  allplansOff = 0;                        // when that last failed: not asked again for 10 min
  planEndsSeen = new Map<string, [number, string | null, string | null]>();   // flight -> (when, origin, destination)
  planTried = new Map<string, number>();  // flight -> when its plan was last asked in the background
  focus = new Map<string, [string, string, number]>();   // "session|airport" -> (session, airport, when a page last had it picked)
  planSent: number[] = [];
  planBusy = false;
  routes: Cached<any[]>;
  atis: Cached<any>;
  logs: Cached<any>;                      // a flight's logbook entry: user data, 5 min minimum
  logMiss = new Map<string, number>();
  liveries: Cached<Map<string, [string, string]>>;   // reference data: at most once an hour, kept no longer than that
  worldMade = new Map<string, [Ac[], number, string]>();       // server key -> (list, fetch time, worldwide JSON)
  areas = new Map<string, [Ac[], string, string, number]>();    // area -> (list, error, answer JSON, answer t)
  byId!: Map<string, Ap>;
  private janitorT = now();

  constructor(env: IFEnv, private data: Data) {
    this.c = new Client(env);
    this.sessions = new Cached(this.c, 600, 0, LIVE_MAX_AGE);
    this.flights = new Cached(this.c, 15, 0, 300);
    this.world = new Cached(this.c, 60, 4, LIVE_MAX_AGE);
    this.atc = new Cached(this.c, 60, 4, 180);
    this.plans = new Cached(this.c, 60);
    this.allplans = new Cached(this.c, 60, 4, LIVE_MAX_AGE);
    this.routes = new Cached(this.c, 60);
    this.atis = new Cached(this.c, 60);
    this.logs = new Cached(this.c, 300);
    this.liveries = new Cached(this.c, 3600, 4, 0, 3600);
  }

  async ready() {
    this.byId ??= (await this.data.index()).byId;
    if (now() - this.janitorT > 60) this.janitor();
  }

  janitor() {
    const t = (this.janitorT = now());
    for (const c of [this.sessions, this.flights, this.world, this.atc, this.plans, this.allplans, this.routes, this.atis, this.logs]) c.expire(LIVE_MAX_AGE);
    this.liveries.expire(3600);
    for (const [k, v] of this.planEndsSeen) if (t - v[0] > LIVE_MAX_AGE) this.planEndsSeen.delete(k);
    for (const [k, v] of this.planTried) if (t - v > LIVE_MAX_AGE) this.planTried.delete(k);
    for (const [k, v] of this.focus) if (t - v[2] > FOCUS_S) this.focus.delete(k);
    for (const [k, v] of this.worldMade) if (t - v[1] > LIVE_MAX_AGE) this.worldMade.delete(k);
    for (const [k, v] of this.areas) if (t - v[3] > LIVE_MAX_AGE) this.areas.delete(k);
  }

  // ---------------------------------------------------------------- servers
  async servers(): Promise<[Srv[], string]> {
    const [v, , err] = await this.sessions.get("s", "/sessions");
    const out: Srv[] = [];
    for (const s of v || []) {
      const key = WORLDS[s.worldType];
      if (key && !out.some(o => o.key === key)) out.push({ key, id: s.id, name: s.name || key[0].toUpperCase() + key.slice(1), users: s.userCount || 0 });
    }
    const order = ["casual", "training", "expert"];
    out.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
    return [out, err];
  }

  async session(key: string): Promise<[Srv | null, string]> {
    const [srv, err] = await this.servers();
    return [srv.find(o => o.key === key) || srv.find(o => o.key === "expert") || null, err];
  }

  async liveryNames(wait = true): Promise<Map<string, [string, string]>> {
    if (!wait && !this.liveries.has("l")) return new Map();
    const [v] = await this.liveries.get("l", "/aircraft/liveries",
      r => new Map((r || []).map((x: any) => [x.id, [x.aircraftName || "", x.liveryName || ""]])));
    return v || new Map();
  }

  // ---------------------------------------------------------------- flights
  /** world status: per-flight origin and destination from flight plans. Without `wait`, only what's already cached */
  async status(s: Srv, wait = true): Promise<Ends> {
    const conv = (r: any): Ends => {
      const orig: Record<string, string> = {}, dest: Record<string, string> = {};
      for (const ap of r || []) {
        for (const f of ap.outboundFlights || []) orig[f] = ap.airportIcao;
        for (const f of ap.inboundFlights || []) dest[f] = ap.airportIcao;
      }
      return { orig, dest };
    };
    const v = (wait || this.world.has(s.id) ? (await this.world.get(s.id, `/sessions/${s.id}/world`, conv))[0] : null) || { orig: {}, dest: {} };
    // a filed plan's first and last airports win: the world status leaves out some flights whose plan ends at the airport
    const p = (wait || this.allplans.has(s.id) ? await this.planEnds(s) : null) || { orig: {}, dest: {} };
    const orig = { ...v.orig, ...p.orig }, dest = { ...v.dest, ...p.dest };
    for (const [fid, [, o, d]] of this.planEndsSeen) {
      if (o) orig[fid] = o;
      if (d) dest[fid] = d;
    }
    return { orig, dest };
  }

  /** (origin, destination) from a plan's fixes [name, lat, lon]: its first and final fixes, each when it's an airport; a plan
   *  that ends on an approach's fixes instead goes to the airport whose runway its last leg lines up with */
  async endsOf(pts: any[][]): Promise<[string | null, string | null]> {
    const n = pts.filter(x => x && (x[0] || "").trim()).map(x => [(x[0] || "").trim().toUpperCase(), x[1], x[2]]);
    if (n.length < 2) return [null, null];
    const o = this.byId.has(n[0][0]) ? n[0][0] : null;
    const last = n[n.length - 1];
    const d = this.byId.has(last[0]) ? last[0] : await this.runwayAhead([n[n.length - 2][1], n[n.length - 2][2]], [last[1], last[2]]);
    return [o, d];
  }

  /** the airports with runways in the 1-degree cells (lat, lon) given, in the airports' own order, from the tiles */
  private async rwyCells(cells: [number, number][]): Promise<Map<string, ApFull[]>> {
    const tiles = [...new Set(cells.map(([y, x]) => `${Math.floor(y / 5)}_${Math.floor(x / 5)}`))];
    const want = new Set(cells.map(([y, x]) => `${y},${x}`)), out = new Map<string, ApFull[]>();
    for (const rows of await Promise.all(tiles.map(t => this.data.file<ApFull[]>(`tiles/${t}.json`)))) {
      for (const ap of rows || []) {
        const k = `${Math.floor(ap[5])},${Math.floor(ap[6])}`;
        if (want.has(k) && ap[9]?.length && "LMS".includes(ap[8])) (out.get(k) || out.set(k, []).get(k)!).push(ap);
      }
    }
    return out;
  }

  /** the airport whose runway the leg a -> b ([lat, lon] each) is lined up to land on, within 15 nm of b; else one within 3 nm of b */
  async runwayAhead(a: any[], b: any[]): Promise<string | null> {
    if (a.some(v => v == null) || b.some(v => v == null) || (Math.abs(b[0]) < 1e-6 && Math.abs(b[1]) < 1e-6)) return null;
    const trk = gcNm(a[0], a[1], b[0], b[1]) > 0.2 ? gcBrg(a[0], a[1], b[0], b[1]) : null;
    const diff = (x: number, y: number) => Math.abs(pymod(x - y + 180, 360) - 180);
    const cy = Math.floor(b[0]), cx = Math.floor(b[1]), kx = Math.abs(b[0]) < 60 ? 1 : 2;
    const cells: [number, number][] = [];
    for (let y = cy - 1; y <= cy + 1; y++) for (let x = cx - kx; x <= cx + kx; x++) cells.push([y, pymod(x + 180, 360) - 180]);
    const grid = await this.rwyCells(cells);
    let best: [number, string] | null = null, near: [number, string] | null = null;
    for (const [y, x] of cells) {
      for (const ap of grid.get(`${y},${x}`) || []) {
        const dap = gcNm(b[0], b[1], ap[5], ap[6]);
        if (dap > 25) continue;
        if (dap <= 3 && (near === null || dap < near[0])) near = [dap, ap[0]];
        if (trk === null) continue;
        for (const r of ap[9] as number[][]) {
          for (const [t, f] of [[[r[2], r[3]], [r[4], r[5]]], [[r[4], r[5]], [r[2], r[3]]]]) {   // land at t, rolling toward f
            if (diff(gcBrg(t[0], t[1], f[0], f[1]), trk) > 30) continue;
            const dt = gcNm(b[0], b[1], t[0], t[1]);
            const off = dt > 0.05 ? ((gcBrg(b[0], b[1], t[0], t[1]) - trk) * Math.PI) / 180 : 0;
            const along = dt * Math.cos(off), cross = Math.abs(dt * Math.sin(off));
            if (-1 < along && along < 15 && cross < 1.5 + along * 0.1) {
              const score = along + 4 * cross;
              if (best === null || score < best[0]) best = [score, ap[0]];
            }
          }
        }
      }
    }
    return best ? best[1] : near ? near[1] : null;
  }

  /** a plan's fixes [name, lat, lon], procedures' fixes included, and those with no position */
  static planFixes(fp: any): any[][] {
    const out: any[][] = [];
    const walk = (items: any[]) => {
      for (const it of items || []) {
        if (it.children?.length) walk(it.children);
        else { const loc = it.location || {}; out.push([it.identifier || it.name || "", loc.latitude ?? null, loc.longitude ?? null]); }
      }
    };
    walk((fp || {}).flightPlanItems);
    return out.length ? out : ((fp || {}).waypoints || []).filter((w: any) => typeof w === "string").map((w: string) => [w, null, null]);
  }

  /** per-flight origin and destination from every flight's filed plan (v3 only; v2 says 404) */
  async planEnds(s: Srv): Promise<Ends | null> {
    if (!this.c.base.endsWith("/v3") || now() < this.allplansOff) return null;
    const conv = async (r: any): Promise<Ends> => {
      const orig: Record<string, string> = {}, dest: Record<string, string> = {};
      for (const fp of r || []) {
        const fid = fp.flightId, [o, d] = await this.endsOf(Live.planFixes(fp));
        if (fid && o) orig[fid] = o;
        if (fid && d) dest[fid] = d;
      }
      return { orig, dest };
    };
    const [v, , err] = await this.allplans.get(s.id, `/sessions/${s.id}/flightplans`, conv);
    if (v === null && err.startsWith("HTTP")) this.allplansOff = now() + 600;
    return v;
  }

  async flightList(key: string): Promise<[Srv | null, Ac[], number, string]> {
    const [s, err0] = await this.session(key);
    if (!s) return [null, [], 0, err0 || "no servers"];
    // nothing yet for what a list is converted with: fetched alongside the list (the globe's dots need none of it)
    if (this.flights.due(s.id)) {
      if (!this.liveries.has("l")) this.liveryNames().catch(() => {});
      if (!this.world.has(s.id)) this.status(s).catch(() => {});
      if (!this.allplans.has(s.id)) this.planEnds(s).catch(() => {});
    }
    const [acs, t, err] = await this.flights.get(s.id, `/sessions/${s.id}/flights`, raw => this.convert(s, raw, now()));
    return acs === null ? [s, [], 0, err] : [s, acs, t, err];
  }

  routeOf(st: Ends, fid: string) {
    const o = st.orig[fid], d = st.dest[fid];
    if (!o && !d) return null;
    const ao = this.byId.get(o || ""), ad = this.byId.get(d || "");
    return [o || "", ao ? ao[5] : null, ao ? ao[6] : null, d || "", ad ? ad[5] : null, ad ? ad[6] : null];
  }

  async convert(s: Srv, raw: any[], t: number): Promise<Ac[]> {
    const names = await this.liveryNames(false), st = await this.status(s, false);
    const out: Ac[] = [];
    for (const f of raw || []) {
      const lat = f.latitude, lon = f.longitude;
      if (lat == null || lon == null) continue;
      const gs = f.speed || 0, alt = f.altitude || 0;
      const ground = gs < 45 && Math.abs(f.verticalSpeed || 0) < 300;
      const [ac, liv] = names.get(f.liveryId) || ["", ""];
      out.push({
        id: f.flightId, cs: (f.callsign || "").trim() || "----", lat: pyRound(lat, 5), lon: pyRound(lon, 5),
        alt: Math.trunc(alt), gs: pyRound(gs), hdg: pyRound(pointing(f, gs), 1),
        vs: Math.trunc(f.verticalSpeed || 0), ts: parseT(f.lastReport) || t, ground, air: !ground,
        type: typeCode(ac), acName: ac, livery: liv, user: f.username || "",
        vo: f.virtualOrganization || "", away: (f.pilotState || 0) !== 0,
        state: PILOT_STATES[f.pilotState || 0] || "", uid: f.userId || "",
        head: pyRound(f.heading || 0),
        route: this.routeOf(st, f.flightId), reg: "", sq: "", emer: "", hex: "", cat: "",
      });
    }
    return out;
  }

  /** the flights within nm of (lat, lon), as JSON: the same area again on the same list is the same answer */
  async area(key: string, lat: number, lon: number, nm: number): Promise<string> {
    await this.ready();
    let [s, acs, t, err] = await this.flightList(key);
    if (!this.c.configured) err = "no API key";
    const ak = `${s && s.key}|${lat}|${lon}|${nm}`, hit = this.areas.get(ak);
    if (hit && hit[0] === acs && hit[1] === err) return hit[2];
    const dlat = nm / 60 + 0.1, out: Ac[] = [];
    for (const a of acs) {
      if (Math.abs(a.lat - lat) > dlat) continue;
      const d = gcNm(lat, lon, a.lat, a.lon);
      if (d <= nm) { const { uid: _, ...rest } = a; out.push({ ...rest, dist: pyRound(d, 1) }); }
    }
    if (s) this.wantPlans(s, out, acs);
    const ans = JSON.stringify({
      ok: !!t && !err, err, t, src: "Infinite Flight Live API", srv: s && { key: s.key, name: s.name, users: s.users },
      center: [pyRound(lat, 3), pyRound(lon, 3)], nm: pyRound(nm), aircraft: out,
    });
    if (acs.length) {
      if (this.areas.size > 1000) this.areas.clear();
      this.areas.set(ak, [acs, err, ans, now()]);
    }
    return ans;
  }

  /** every flight on the server, as JSON: made once per flight list, so each request until the next gets the same text */
  async everywhere(key: string): Promise<string> {
    await this.ready();
    const [s, acs, t] = await this.flightList(key);
    if (s) this.wantPlans(s, [], acs);
    const k = String(s && s.key), hit = this.worldMade.get(k);
    if (hit && hit[0] === acs) return hit[2];
    // then each flight's origin and destination ('' when not known), so a zoomed-out ARR / DEP view picks out an
    // airport's arrivals and departures however far away
    const ac = acs.map(a => [a.id, a.lat, a.lon, pyRound(a.hdg), a.gs, pyRound(a.alt / 100), Math.trunc(a.ts), a.cs, a.ground ? 1 : 0,
      (a.route || ["", 0, 0, ""])[0], (a.route || ["", 0, 0, ""])[3]]);
    const body = JSON.stringify({ ok: !!t, t, every: 15, src: "Infinite Flight", ac, est: [] });
    if (acs.length) this.worldMade.set(k, [acs, t, body]);
    return body;
  }

  // ---------------------------------------------------------------- ATC, ATIS, one flight
  async atcList(key: string) {
    await this.ready();
    const [s, err0] = await this.session(key);
    if (!s) return { ok: false, err: err0, atc: [] };
    const conv = (r: any) => (r || []).map((x: any) => ({
      icao: x.airportName || "", type: FREQ[x.type] || "ATC", user: x.username || "",
      lat: x.latitude ?? null, lon: x.longitude ?? null, since: parseT(x.startTime),
    }));
    const [v, t, err] = await this.atc.get(s.id, `/sessions/${s.id}/atc`, conv);
    return { ok: v !== null, err, t, atc: v || [], airports: await this.atcAirports(s, v || []) };
  }

  /** the airports with ATC open, each with its inbound flights (by filed flight plan), nearest first */
  async atcAirports(s: Srv, atc: any[]) {
    const staffed = new Map<string, string[]>();
    for (const f of atc) {
      if (f.type !== "Center" && f.icao) { const k = f.icao.toUpperCase(); (staffed.get(k) || staffed.set(k, []).get(k)!).push(f.type); }
    }
    if (!staffed.size) return [];
    const dest = (await this.status(s)).dest;
    const [, acs] = await this.flightList(s.key);
    const inb = new Map<string, Ac[]>();
    for (const a of acs) {
      const d = (dest[a.id] || "").toUpperCase();
      if (staffed.has(d)) (inb.get(d) || inb.set(d, []).get(d)!).push(a);
    }
    const out: any[] = [];
    for (const [icao, types] of staffed) {
      const ap = this.byId.get(icao);
      const rows = (inb.get(icao) || []).map(a => ({
        id: a.id, cs: a.cs, type: a.type, alt: a.alt, gs: a.gs, ground: a.ground, lat: a.lat, lon: a.lon,
        nm: ap ? pyRound(gcNm(ap[5], ap[6], a.lat, a.lon)) : null,
      }));
      rows.sort((x, y) => (x.nm ?? 1e9) - (y.nm ?? 1e9));
      out.push({ icao, ap: ap || null, atc: [...new Set(types)], inbound: rows });
    }
    out.sort((x, y) => y.inbound.length - x.inbound.length || (x.icao < y.icao ? -1 : x.icao > y.icao ? 1 : 0));
    return out;
  }

  async airportAtis(key: string, icao: string): Promise<string | null> {
    await this.ready();
    const [s] = await this.session(key);
    if (!s || !/^[A-Z0-9]{3,4}$/.test(icao)) return null;
    if (this.byId.has(icao)) this.focus.set(`${s.id}|${icao}`, [s.id, icao, now()]);     // the airport this page has picked
    const [v] = await this.atis.get(`${s.id}|${icao}`, `/sessions/${s.id}/airport/${icao}/atis`);
    return typeof v === "string" ? v : null;
  }

  static planConv(r: any) {
    const pts: any[] = [], procs: any[] = [];
    const walk = (items: any[], proc: string) => {
      for (const it of items || []) {
        if (it.children?.length) {
          procs.push([it.name || it.identifier || "", PROC_TYPES[it.type] || "procedure"]);
          walk(it.children, it.name || proc);
          continue;
        }
        const loc = it.location || {}, la = loc.latitude, lo = loc.longitude;
        if (la == null || lo == null || (Math.abs(la) < 1e-6 && Math.abs(lo) < 1e-6)) continue;
        pts.push([it.name || it.identifier || "", pyRound(la, 5), pyRound(lo, 5), "altitude" in it ? it.altitude : -1, proc || ""]);
      }
    };
    walk((r || {}).flightPlanItems, "");
    const alts = pts.map(p => p[3]).filter(a => typeof a === "number" && a > 0);
    return { ifr: (r || {}).flightPlanType === 1, pts, procs, cruise: alts.length ? Math.max(...alts) : null, updated: parseT((r || {}).lastUpdate) };
  }

  async planOf(s: Srv, fid: string) {
    const [p, , perr] = await this.plans.get(`${s.id}|${fid}`, `/sessions/${s.id}/flights/${fid}/flightplan`,
      async r => { await this.noteEnds(fid, r); return Live.planConv(r); });
    return [p, perr] as const;
  }

  /** keep the origin and destination of a flight's plan (as it came from the API) for the flight lists */
  async noteEnds(fid: string, r: any) {
    const fx = Live.planFixes(r);
    if (fx.length) {
      const [o, d] = await this.endsOf(fx);
      if (o || d) {
        if (this.planEndsSeen.size > 5000) this.planEndsSeen.clear();
        this.planEndsSeen.set(fid, [now(), o, d]);
      }
    }
  }

  /** how far (nm) a flight is from the nearest airport picked on this server that it looks to be going to, else null */
  toward(a: Ac, picked: Ap[]): number | null {
    let best: number | null = null;
    for (const ap of picked) {
      const d = gcNm(a.lat, a.lon, ap[5], ap[6]);
      if (d > TOWARD_NM || (best !== null && d >= best)) continue;
      if (d <= TOWARD_NEAR || Math.abs(pymod(a.hdg - gcBrg(a.lat, a.lon, ap[5], ap[6]) + 180, 360) - 180) <= TOWARD_DEG) best = d;
    }
    return best;
  }

  /** Airborne flights with no destination known (Autopilot+ ones, mostly): their own plans, in the background. First
   *  those that look to be arriving at an airport a page has picked (nearest first), so its arrivals are complete within
   *  minutes; then those in the area asked for (nearest first), then the server's others (asked longest ago first). Only
   *  from what the minute's budget has left after the flight lists, world status and ATC, at most half of it, and each
   *  flight's plan at most every 10 min; the destination shows from the next flight list on. */
  wantPlans(s: Srv, near: Ac[], acs: Ac[]) {
    if (!this.c.configured || this.planBusy) return;
    const t0 = now();
    if (this.c.base.endsWith("/v3") && t0 >= this.allplansOff && this.allplans.has(s.id)) return;   // every flight's plan is there already
    const most = Math.max(2, Math.floor(this.c.rpm / 2));
    if (this.planSent.filter(x => t0 - x < 60).length >= most) return;
    const aging = (id: string) => { const e = this.planEndsSeen.get(id); return !!e && t0 - e[0] > PLAN_AGAIN; };
    const unknown = (xs: Ac[]) => xs.filter(a => !a.ground && (!(a.route && a.route[3]) || aging(a.id)) && t0 - (this.planTried.get(a.id) || 0) > PLAN_RETRY);
    const picked = [...this.focus.values()].filter(v => v[0] === s.id && t0 - v[2] <= FOCUS_S).map(v => this.byId.get(v[1])!);
    const arr = picked.length ? unknown(acs).map(a => [this.toward(a, picked), a] as const).filter(x => x[0] !== null) : [];
    const want = arr.sort((x, y) => x[0]! - y[0]!).map(x => x[1]);
    const first = new Set(want.map(a => a.id));
    want.push(...unknown(near).filter(a => !first.has(a.id)).sort((a, b) => (a.dist || 0) - (b.dist || 0)));
    if (want.length < 8) {
      const ids = new Set(want.map(a => a.id));
      want.push(...unknown(acs).filter(a => !ids.has(a.id))
        .sort((a, b) => (this.planTried.get(a.id) || 0) - (this.planTried.get(b.id) || 0)).slice(0, 8 - want.length));
    }
    if (!want.length) return;
    this.planBusy = true;
    (async () => {
      for (const a of want.slice(0, 8)) {
        const t = now();
        this.planSent = this.planSent.filter(x => t - x < 60);
        if (this.planSent.length >= most) return;
        let r: any = null;
        try {
          r = await this.c.get(`/sessions/${s.id}/flights/${a.id}/flightplan`, Math.max(8, Math.floor(this.c.rpm / 3)));
        } catch (e) {
          if (e instanceof ApiError && (e.message === "busy" || e.message === "rate limited")) return;
          r = null;
        }
        this.planSent.push(t);
        // no plan filed (HTTP 400): not asked again for twice as long, leaving more of the budget for the rest
        this.planTried.set(a.id, t + (r === null ? PLAN_RETRY : 0));
        if (r !== null) await this.noteEnds(a.id, r);
      }
    })().catch(() => {}).finally(() => { this.planBusy = false; });
  }

  async flight(key: string, fid: string) {
    await this.ready();
    const [s] = await this.session(key);
    if (!s || !UUID.test(fid)) return { ok: false };
    const [p, perr] = await this.planOf(s, fid);
    const out: any = { ok: true, plan: p, planErr: perr, ...(await this.logbook(key, fid)) };
    if (s.key === "expert" || s.key === "training") {      // IF keeps flown routes only on these two
      const [r, , rerr] = await this.routes.get(`${s.id}|${fid}`, `/sessions/${s.id}/flights/${fid}/route`,
        r => (r || []).map((x: any) => [pyRound(x.latitude, 4), pyRound(x.longitude, 4), pyRound(x.altitude || 0),
          pyRound(x.groundSpeed || 0), parseT(x.date)]));
      out.track = r;
      out.trackErr = rerr;
    }
    return out;
  }

  /** {log: the flight's entry in its pilot's logbook (GET /users/{userId}/flights/{flightId}), logErr: why not} */
  async logbook(key: string, fid: string) {
    const [, acs] = await this.flightList(key);
    const a = acs.find(x => x.id === fid);
    if (!a || !UUID.test(a.uid)) return { log: null, logErr: "flight not in the list" };
    const conv = (f: any) => {
      f = f || {};
      const ls = (f.landingStats || []).slice(-1), l = ls[0] || {};
      return {
        min: f.totalTime ?? null, day: f.dayTime ?? null, night: f.nightTime ?? null, landings: f.landingCount ?? null,
        fuel: f.fuelUsedKg ?? null, xp: f.xp ?? null, from: f.originAirport || "", to: f.destinationAirport || "",
        since: parseT(f.created),
        viol: (f.violations || []).map((v: any) => [v.level ?? null, v.type || v.description || ""]),
        landing: Object.keys(l).length ? {
          g: l.maxGForce ?? null, vs: l.verticalSpeed ?? null, ias: l.indicatedAirspeed ?? null, cl: l.centerlineDistance ?? null,
          tdz: l.distanceFrom1kftMarker ?? null, roll: l.groundRollDistance ?? null, t: parseT(l.timestamp),
        } : null,
      };
    };
    const k = `${a.uid}|${fid}`;
    if (now() - (this.logMiss.get(k) || 0) < 300) return { log: null, logErr: "no logbook entry" };
    const [v, , err] = await this.logs.get(k, `/users/${a.uid}/flights/${fid}`, conv);
    if (v === null && err.startsWith("HTTP 404")) {
      if (this.logMiss.size > 5000) this.logMiss.clear();
      this.logMiss.set(k, now());
    }
    return { log: v, logErr: err };
  }

  async serversAnswer() {
    const [v, err] = await this.servers();
    return { ok: v.length > 0, err: this.c.configured ? err : "no API key", servers: v };
  }
}

/** the direction to draw a flight in: its track, but stopped (2 kt or less, where the page doesn't move it on either)
 *  its heading, as Infinite Flight gives a parked aircraft's track as 0 */
const pointing = (f: any, gs: number): number =>
  (f.heading != null && (f.track == null || pyRound(gs) <= 2) ? f.heading : f.track) || 0;

/** The one place Infinite Flight's data lives: the Worker asks it through RPC (one object for everyone, by name) */
export class IFLive extends DurableObject<IFEnv> {
  private live: Live;
  constructor(ctx: DurableObjectState, env: IFEnv) {
    super(ctx, env);
    this.live = new Live(env, new Data(env.ASSETS));
  }
  // JSON-shaped answers (typed unknown here: the RPC types of the deeper ones are more than TypeScript will work out)
  area(key: string, lat: number, lon: number, nm: number): Promise<string> { return this.live.area(key, lat, lon, nm); }
  world(key: string): Promise<string> { return this.live.everywhere(key); }
  atis(key: string, icao: string): Promise<string | null> { return this.live.airportAtis(key, icao); }
  async servers(): Promise<unknown> { await this.live.ready(); return this.live.serversAnswer(); }
  atc(key: string): Promise<unknown> { return this.live.atcList(key); }
  flight(key: string, fid: string): Promise<unknown> { return this.live.flight(key, fid); }
}
