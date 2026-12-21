// infinitescope on Cloudflare Workers: scope's worker with Infinite Flight's data from one Durable Object (live.ts), so
// every visitor shares its one in-memory cache and requests-per-minute budget. The page, map files and airport data
// are static assets built by scope's tools/build_site.py; see the README.
//
// Nothing from Infinite Flight goes into Cloudflare's cache: there is no `edge` here, and every answer is no-store.
import { atis, hazards, scope, type Env } from "../../scope/worker/src";
import type { IFLive } from "./live";

export { IFLive } from "./live";

const UA = { "User-Agent": "infinitescope/1 (infinitescope.kyleboas.com)" };
const live = (env: Env) => (env.IF_LIVE as DurableObjectNamespace<IFLive>).getByName("if");

export default scope(env => ({
  maxNm: 400,
  features: ["servers", "atc", "flight", "wx"],
  traffic: (c, lat, lon, nm, kw) => live(c.env).area(kw.server || "", lat, lon, nm),
  world: (c, kw) => live(c.env).world(kw.server || ""),
  // Infinite Flight's ATIS; with none open, the real airport's D-ATIS (type real-arr, real-dep, real-combined), so the
  // card still picks the runways in use and their procedures, as livescope does
  // `fast` (a page's first ask): the game's own answer alone, marked partial, when the real weather takes over 150 ms
  // more; the page then asks for all of it
  async atis(c, ident, kw) {
    const real = atis(ident, true, UA), txt = await live(c.env).atis(kw.server || "", ident.toUpperCase());
    const mine = txt ? [{ type: "if", code: "", text: txt, time: "" }] : null;
    const d = kw.fast ? await Promise.race([real, new Promise<null>(ok => setTimeout(() => ok(null), 150))]) : await real;
    if (!d) {
      c.ctx.waitUntil(real);            // finished into the cache, for the ask that follows
      return { atis: mine || [], metar: null, partial: true };
    }
    if (mine) return { ...d, atis: mine };
    return { ...d, atis: (d.atis as any[]).map(x => ({ ...x, type: "real-" + (x.type || "combined") })) };
  },
  endpoints: {
    servers: c => live(c.env).servers(),
    atc: (c, s) => live(c.env).atc(s("srv", 10)),
    flight: (c, s) => live(c.env).flight(s("srv", 10), s("id", 40)),
    wx: c => hazards(c.ctx),
  },
}));
