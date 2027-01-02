/* ═══════════════════════════════════════════════════════════════════════
   through-flights.js — Monitors in the Terminal · used by browse-timetables and view-the-monitors

   A through flight keeps one flight number over several segments (Southwest is full of them).
   Each segment is its own row in flights. Two rows are the same through flight when they share
   airline + flight number + season, the second leaves from where the first landed, within
   MAX_GROUND minutes of its arrival, on a matching day. A through flight only moves on to
   airports it hasn't visited: out-and-back turns (ATL–CHS–ATL) are not continuations.

     ThroughFlights.load(baseUrl, season, flights, { signal, headers })
        -> Promise<Map<flight id, { segments: [row, ...] (in order), index: position of this flight }>>
        Only flights that are part of a longer through flight appear in the map.
     ThroughFlights.shortPlace(name, code)   "Chicago, IL - O'Hare (ORD)" -> "Chicago-O'Hare"
   ═══════════════════════════════════════════════════════════════════════ */
(function () {
    'use strict';
    const MAX_GROUND = 180;       // minutes on the ground between segments of one through flight
    const NUM_CHUNK = 120;        // flight numbers per request
    const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
    const cache = new Map();      // season -> Map(key -> rows)   (rows for airline|flight keys already fetched)

    const mins = t => { if (!t) return null; const p = String(t).split(':'); const h = +p[0], m = +p[1]; return (isNaN(h) || isNaN(m)) ? null : h * 60 + m; };
    const keyOf = f => `${String(f.airline_name || '').trim().toLowerCase()}|${String(f.flight || '').trim().toLowerCase()}`;
    const daysOf = s => s ? DAYS.filter(d => String(s).includes(d)) : DAYS.slice();
    const rot = (d, n) => DAYS[(DAYS.indexOf(d) + n) % 7];
    function pgQuote(v) { return encodeURIComponent('"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'); }

    async function fetchRows(url, signal, headers) {
        const out = [];
        for (let offset = 0, guard = 0; guard < 50; guard++) {
            const res = await fetch(`${url}&limit=1000&offset=${offset}`, { headers: headers || {}, signal });
            if (!res.ok) throw new Error(`API error ${res.status}`);
            const batch = await res.json();
            out.push(...batch);
            if (batch.length < 1000) break;
            offset += batch.length;
        }
        return out;
    }

    // Does b continue a? Returns ground minutes, or null.
    function groundIfLinked(a, b) {
        if (a.dest_code !== b.origin_code || a.id === b.id) return null;
        if (b.dest_code === a.origin_code) return null;   // a turn back to where it came from
        const arr = mins(a.arrive), dep = mins(b.depart), aDep = mins(a.depart);
        if (arr === null || dep === null || aDep === null) return null;
        const ground = (dep - arr + 1440) % 1440;
        if (ground < 1 || ground > MAX_GROUND) return null;
        // Day check: a's departure days, shifted by any midnight crossed in the air or on the ground.
        // Some sources list every segment under the first segment's days, so the unshifted days count too.
        const shift = (arr < aDep ? 1 : 0) + (dep < arr ? 1 : 0);
        const bDays = new Set(daysOf(b.days));
        return daysOf(a.days).some(d => bDays.has(rot(d, shift)) || bDays.has(d)) ? ground : null;
    }

    function buildChains(rows) {
        const groups = new Map();
        rows.forEach(r => { const k = keyOf(r); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); });
        const next = new Map(), prev = new Map();
        groups.forEach(g => {
            if (g.length < 2) return;
            g.forEach(a => {
                let best = null, bestG = Infinity;
                g.forEach(b => { const gr = groundIfLinked(a, b); if (gr !== null && gr < bestG) { best = b; bestG = gr; } });
                if (best) { next.set(a.id, best); if (!prev.has(best.id) || prev.get(best.id).g > bestG) prev.set(best.id, { r: a, g: bestG }); }
            });
        });
        return { next, prev };
    }

    function chainFor(f, links) {
        const before = [], after = [], seen = new Set([f.id]), airports = new Set([f.origin_code, f.dest_code]);
        // Walk back and forward, stopping at any segment that returns to an airport already on the flight
        for (let p = links.prev.get(f.id); p && !seen.has(p.r.id) && !airports.has(p.r.origin_code) && before.length < 12; p = links.prev.get(p.r.id)) { seen.add(p.r.id); airports.add(p.r.origin_code); before.unshift(p.r); }
        for (let n = links.next.get(f.id); n && !seen.has(n.id) && !airports.has(n.dest_code) && after.length < 12; n = links.next.get(n.id)) { seen.add(n.id); airports.add(n.dest_code); after.push(n); }
        if (!before.length && !after.length) return null;
        return { segments: before.concat([f], after), index: before.length };
    }

    async function load(baseUrl, season, flights, opts) {
        opts = opts || {};
        if (!cache.has(season)) cache.set(season, new Map());
        const known = cache.get(season);
        const wanted = flights.filter(f => f && f.id != null && String(f.flight || '').trim() && String(f.airline_name || '').trim());
        const missing = [...new Set(wanted.map(keyOf))].filter(k => !known.has(k));
        if (missing.length) {
            const byNum = new Map();   // flight number -> airline names
            wanted.forEach(f => { if (missing.includes(keyOf(f))) { const n = String(f.flight).trim(); if (!byNum.has(n)) byNum.set(n, new Set()); byNum.get(n).add(String(f.airline_name).trim()); } });
            const nums = [...byNum.keys()], reqs = [];
            for (let i = 0; i < nums.length; i += NUM_CHUNK) {
                const part = nums.slice(i, i + NUM_CHUNK);
                const airlines = [...new Set(part.flatMap(n => [...byNum.get(n)]))];
                reqs.push(fetchRows(`${baseUrl}/flights?season=eq.${encodeURIComponent(season)}&airline_name=in.(${airlines.map(pgQuote).join(',')})&flight=in.(${part.map(pgQuote).join(',')})&order=id.asc`, opts.signal, opts.headers));
            }
            const got = (await Promise.all(reqs)).flat();
            missing.forEach(k => known.set(k, []));
            got.forEach(r => { const k = keyOf(r); if (known.has(k) && !known.get(k).some(x => x.id === r.id)) known.get(k).push(r); });
        }
        const pool = [...new Set(wanted.map(keyOf))].flatMap(k => known.get(k) || []);
        const links = buildChains(pool);
        const out = new Map();
        wanted.forEach(f => {
            const self = (known.get(keyOf(f)) || []).find(r => r.id === f.id) || f;
            const c = chainFor(self, links);
            if (c) out.set(f.id, c);
        });
        return out;
    }

    // "Chicago, IL - O'Hare (ORD)" -> "Chicago-O'Hare" · "Denver, CO (DEN)" -> "Denver" · "Frankfurt, Germany (FRA)" -> "Frankfurt"
    function shortPlace(name, code) {
        if (!name) return code || '';
        let s = String(name).replace(/\s*\([A-Z0-9]{3,4}\)\s*$/, '');
        const dash = s.indexOf(' - ');
        const city = (dash >= 0 ? s.slice(0, dash) : s).replace(/,.*$/, '').trim();
        const airport = dash >= 0 ? s.slice(dash + 3).trim() : '';
        return airport ? `${city}-${airport}` : (city || code || name);
    }

    window.ThroughFlights = { load, shortPlace, _buildChains: buildChains, _chainFor: chainFor, _cache: cache };
})();
