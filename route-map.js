/* ═══════════════════════════════════════════════════════════════════════
   route-map.js — "Map these results" for Monitors in the Terminal
   A zoomable route map in the style of the maps printed in old airline
   timetables: manila paper, inked coastlines, curved route lines, city labels.

   Usage
     const map = RouteMap.create(containerEl, { baseUrl, nameFor, onClose });
     await map.render({ flights, title, subtitle, perDay, perDayLabel });
     map.destroy();

     flights: rows with origin_code, dest_code, airline_name, days
     emphasize: optional airport codes to feature (search origin/destination, the
                board's airport): ringed dot, always labeled, never an off-map arrow
     nameFor(code) -> display name, e.g. "Charleston, SC (CHS)" (optional)
     perDay: true when results are already limited to one day of the week
             (each flight then counts once instead of its days per week)

   Data
     Airport locations: airports.latitude / airports.longitude (Supabase).
     Map outlines: Natural Earth (public domain) via world-atlas / us-atlas,
     plus route-map-lakes.json (Great Lakes etc.) served next to this file.
     D3 + topojson-client are loaded from jsDelivr the first time a map opens.
   ═══════════════════════════════════════════════════════════════════════ */
(function () {
    'use strict';

    const CFG = {
        d3: 'https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js',
        topojson: 'https://cdn.jsdelivr.net/npm/topojson-client@3.1.0/dist/topojson-client.min.js',
        world: 'https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/countries-50m.json',
        states: 'https://cdn.jsdelivr.net/npm/us-atlas@3.0.1/states-10m.json',
        lakes: 'route-map-lakes.json'
    };

    // ── Tunables ──────────────────────────────────────────────────────────
    const OUTLIER = {
        coverShare: 0.85,     // the "core" radius covers this share of the network's traffic
        radiusMult: 2.5,      // an airport is far-flung beyond max(radiusMult × core radius,
        radiusAdd: 3000,      //   core radius + radiusAdd km) ...
        maxShare: 0.20,       // ... as long as such routes carry ≤ 20% of the flights
        maxCount: 12          //   and there are no more than 12 of them
    };
    const MIN_EXTENT_DEG = [2.5, 1.8];   // smallest area a map frames (lon, lat half-widths)
    const ARROW_GROUP_DEG = 22;          // far-flung cities within this bearing share one arrow

    const PAPER = '#f3ecd8', OCEAN = '#dfe2d5', INK = '#2b2317', ROUTE = '#bf360c';
    const PALETTE = ['#bf360c', '#1f4e79', '#2e6b3a', '#b8860b', '#6b3a6b', '#1f7a7a', '#7a4a1f'];
    const OTHER = '#8f8673';
    const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

    // ── Loading ───────────────────────────────────────────────────────────
    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = src; s.async = true;
            s.onload = resolve; s.onerror = () => reject(new Error('Could not load ' + src));
            document.head.appendChild(s);
        });
    }
    let libsP = null;
    function ensureLibs() {
        if (libsP) return libsP;
        libsP = (async () => {
            if (!window.d3) await loadScript(CFG.d3);
            if (!window.topojson) await loadScript(CFG.topojson);
        })();
        libsP.catch(() => { libsP = null; });
        return libsP;
    }
    let baseP = null;
    function loadBase() {
        if (baseP) return baseP;
        baseP = (async () => {
            await ensureLibs();
            const getJson = u => fetch(u).then(r => { if (!r.ok) throw new Error('Could not load ' + u); return r.json(); });
            const [world, states, lakes] = await Promise.all([
                getJson(CFG.world), getJson(CFG.states), getJson(CFG.lakes).catch(() => null)
            ]);
            const tj = window.topojson;
            const base = {
                land: tj.feature(world, world.objects.land),
                borders: tj.mesh(world, world.objects.countries, (a, b) => a !== b),
                states: tj.mesh(states, states.objects.states, (a, b) => a !== b),
                lakes: null
            };
            if (lakes) {
                const key = Object.keys(lakes.objects)[0];
                base.lakes = tj.feature(lakes, lakes.objects[key]);
            }
            return base;
        })();
        baseP.catch(() => { baseP = null; });
        return baseP;
    }
    const coordsP = {};
    function loadCoords(baseUrl) {
        if (coordsP[baseUrl]) return coordsP[baseUrl];
        coordsP[baseUrl] = (async () => {
            const out = new Map();
            for (let offset = 0, guard = 0; guard < 50; guard++) {
                const res = await fetch(`${baseUrl}/airports?select=airport_code,latitude,longitude&latitude=not.is.null&order=airport_code.asc&limit=1000&offset=${offset}`);
                if (!res.ok) { const e = new Error('Airport locations are not available'); e.code = 'NO_COORDS'; throw e; }
                const batch = await res.json();
                if (!batch.length) break;
                batch.forEach(r => {
                    const lat = Number(r.latitude), lon = Number(r.longitude);
                    if (r.airport_code && isFinite(lat) && isFinite(lon)) out.set(r.airport_code, [lon, lat]);
                });
                offset += batch.length;
            }
            return out;
        })();
        coordsP[baseUrl].catch(() => { delete coordsP[baseUrl]; });
        return coordsP[baseUrl];
    }

    // ── Data shaping ──────────────────────────────────────────────────────
    function daysPerWeek(days) {
        if (!days) return 7;
        const n = DAYS.filter(d => days.includes(d)).length;
        return n || 7;
    }
    function aggregate(flights, coords, perDay) {
        const routes = new Map(), airports = new Map(), missing = new Set();
        let total = 0;
        for (const f of flights) {
            const o = f.origin_code, d = f.dest_code;
            if (!o || !d || o === d) continue;
            const co = coords.get(o), cd = coords.get(d);
            if (!co) missing.add(o);
            if (!cd) missing.add(d);
            if (!co || !cd) continue;
            const w = perDay ? 1 : daysPerWeek(f.days);
            const [a, b] = o < d ? [o, d] : [d, o];
            const key = a + '|' + b;
            let r = routes.get(key);
            if (!r) { r = { key, a, b, w: 0, byAirline: new Map() }; routes.set(key, r); }
            r.w += w;
            const al = f.airline_name || 'Unknown';
            r.byAirline.set(al, (r.byAirline.get(al) || 0) + w);
            for (const c of [o, d]) {
                let ap = airports.get(c);
                if (!ap) { ap = { code: c, lonlat: coords.get(c), w: 0, routes: 0 }; airports.set(c, ap); }
                ap.w += w;
            }
            total += w;
        }
        const airlineTotals = new Map();
        routes.forEach(r => {
            airports.get(r.a).routes++; airports.get(r.b).routes++;
            let best = null, bw = -1;
            r.byAirline.forEach((v, k) => { airlineTotals.set(k, (airlineTotals.get(k) || 0) + v); if (v > bw) { bw = v; best = k; } });
            r.top = best;
        });
        return { routes: [...routes.values()], airports: [...airports.values()], missing, total, airlineTotals };
    }

    function centroidOf(aps) {
        let x = 0, y = 0, z = 0;
        aps.forEach(a => {
            const λ = a.lonlat[0] * Math.PI / 180, φ = a.lonlat[1] * Math.PI / 180, w = a.w || 1;
            x += Math.cos(φ) * Math.cos(λ) * w; y += Math.cos(φ) * Math.sin(λ) * w; z += Math.sin(φ) * w;
        });
        const r = Math.hypot(x, y, z) || 1;
        return [Math.atan2(y, x) * 180 / Math.PI, Math.asin(z / r) * 180 / Math.PI];
    }

    // Far-flung airports (Piedmont's London flight) that would shrink the main network.
    function splitOutliers(data, keep) {
        const d3 = window.d3, aps = data.airports;
        if (aps.length < 4) return { core: aps, out: [] };
        const c = centroidOf(aps);
        const ds = aps.map(a => ({ a, d: d3.geoDistance(c, a.lonlat) * 6371 })).sort((p, q) => p.d - q.d);
        const W = ds.reduce((s, p) => s + p.a.w, 0);
        let acc = 0, R = ds[ds.length - 1].d;
        for (const p of ds) { acc += p.a.w; if (acc >= OUTLIER.coverShare * W) { R = p.d; break; } }
        const T = Math.max(OUTLIER.radiusMult * R, R + OUTLIER.radiusAdd);
        const out = ds.filter(p => p.d > T && !(keep && keep.has(p.a.code))).map(p => p.a);
        if (!out.length || out.length > OUTLIER.maxCount || aps.length - out.length < 2) return { core: aps, out: [] };
        const outSet = new Set(out.map(a => a.code));
        const share = data.routes.reduce((s, r) => s + ((outSet.has(r.a) || outSet.has(r.b)) ? r.w : 0), 0) / (data.total || 1);
        if (share > OUTLIER.maxShare) return { core: aps, out: [] };
        return { core: aps.filter(a => !outSet.has(a.code)), out };
    }

    function makeProjection(aps, box) {
        const d3 = window.d3;
        const c = centroidOf(aps);
        const rel = lon => ((lon - c[0] + 540) % 360) - 180;
        let lonMin = Infinity, lonMax = -Infinity, latMin = Infinity, latMax = -Infinity;
        aps.forEach(a => {
            const l = rel(a.lonlat[0]);
            lonMin = Math.min(lonMin, l); lonMax = Math.max(lonMax, l);
            latMin = Math.min(latMin, a.lonlat[1]); latMax = Math.max(latMax, a.lonlat[1]);
        });
        const spanLon = lonMax - lonMin, spanLat = latMax - latMin;
        let proj, mode;
        if (spanLon > 130 || (latMin < -5 && latMax > 15 && spanLat > 45)) {
            proj = d3.geoEqualEarth().rotate([-c[0], 0]);
            mode = 'world';
        } else {
            let p1 = latMin + spanLat / 6, p2 = latMax - spanLat / 6;
            if (Math.abs(p2 - p1) < 1) { p1 -= 2; p2 += 2; }
            proj = d3.geoConicEqualArea().parallels([p1, p2]).rotate([-c[0], 0]).center([0, (latMin + latMax) / 2]);
            mode = 'regional';
        }
        // Frame the airports, never tighter than a small regional window
        const pts = aps.map(a => a.lonlat);
        pts.push([c[0] - MIN_EXTENT_DEG[0], c[1] - MIN_EXTENT_DEG[1]], [c[0] + MIN_EXTENT_DEG[0], c[1] + MIN_EXTENT_DEG[1]]);
        proj.fitExtent(box, { type: 'MultiPoint', coordinates: pts });
        return { proj, mode, center: c };
    }

    // ── Labels ────────────────────────────────────────────────────────────
    function cityOf(code, nameFor) {
        const full = (nameFor && nameFor(code)) || '';
        if (!full || full === code) return code;
        let city = full.replace(/\s*\([^)]*\)/g, '');          // drop "(CHS)" and other asides
        city = city.split(',')[0];                             // "Charleston, SC" -> "Charleston"
        city = city.replace(/\s+-\s+.*$/, '');                // "Washington - National" -> "Washington"
        return city.trim() || code;
    }
    function joinNames(names) {
        if (names.length <= 1) return names[0] || '';
        if (names.length === 2) return names[0] + ' & ' + names[1];
        if (names.length === 3) return names[0] + ', ' + names[1] + ' & ' + names[2];
        return names.slice(0, 2).join(', ') + ' & ' + (names.length - 2) + ' more';
    }
    const fmt = n => Math.round(n).toLocaleString('en-US');
    const escH = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    // ── Styles ────────────────────────────────────────────────────────────
    function injectStyles() {
        if (document.getElementById('rm-styles')) return;
        const css = `
.rm-root{position:relative;background:#efe6cf;border:1px solid #bda874;border-radius:3px;box-shadow:3px 4px 0 rgba(120,100,60,.12);font-family:'JetBrains Mono','Consolas','Courier New',monospace;color:${INK};margin:0 0 18px;}
.rm-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding:9px 12px;border-bottom:1px solid #cdbd97;background:#f3ecd8;}
.rm-toggle{display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;color:#6d6247;cursor:pointer;user-select:none;}
.rm-toggle input{accent-color:#bf360c;width:14px;height:14px;margin:0;cursor:pointer;}
.rm-toggle[hidden]{display:none;}
.rm-spacer{flex:1;}
.rm-btn{font-family:inherit;font-size:11px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;background:#fffdf8;color:#6d6247;border:1px solid #bda874;border-radius:2px;padding:5px 9px;cursor:pointer;line-height:1.2;}
.rm-btn:hover{color:#bf360c;border-color:#bf360c;}
.rm-btn[hidden]{display:none;}
.rm-ibtn{min-width:28px;padding:5px 0;text-align:center;font-size:13px;}
.rm-icons{display:inline-flex;gap:6px;margin-left:auto;}
.rm-stage{position:relative;height:560px;overflow:hidden;background:${OCEAN};cursor:grab;touch-action:none;}
.rm-stage:active{cursor:grabbing;}
.rm-stage svg{display:block;width:100%;height:100%;}
.rm-msg{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:30px;font-size:12.5px;font-style:italic;color:#6d6247;background:rgba(243,236,216,.85);}
.rm-msg[hidden]{display:none;}
.rm-cart{position:absolute;left:12px;top:12px;max-width:min(320px,70%);background:rgba(247,242,228,.94);border:1px solid #8a7a5c;outline:1px solid rgba(138,122,92,.35);outline-offset:2px;padding:9px 12px 10px;pointer-events:auto;}
.rm-cart-t{font-size:12.5px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;line-height:1.3;}
.rm-cart-s{font-size:10px;letter-spacing:1px;text-transform:uppercase;color:#6d6247;margin-top:2px;}
.rm-cart-n{font-size:9.5px;letter-spacing:.5px;text-transform:uppercase;color:#9a8f70;margin-top:5px;}
.rm-key{margin-top:7px;padding-top:6px;border-top:1px dotted #bda874;display:grid;grid-template-columns:auto 1fr;gap:3px 8px;align-items:center;font-size:9.5px;letter-spacing:.3px;color:#4a4030;}
.rm-key:empty{display:none;}
.rm-sw{width:26px;height:10px;display:flex;align-items:center;}
.rm-sw i{display:block;width:26px;border-radius:2px;}
.rm-cart-x{position:absolute;right:4px;top:2px;background:none;border:none;font-size:11px;color:#9a8f70;cursor:pointer;padding:2px 4px;}
.rm-cart.min .rm-key,.rm-cart.min .rm-cart-n,.rm-cart.min .rm-cart-s{display:none;}
.rm-tip{position:absolute;pointer-events:none;background:#2b2317;color:#f3ecd8;font-size:11px;line-height:1.45;padding:6px 9px;border-radius:2px;max-width:280px;box-shadow:2px 2px 0 rgba(0,0,0,.2);z-index:5;}
.rm-tip[hidden]{display:none;}
.rm-tip b{color:#fff;letter-spacing:.5px;}
.rm-tip .rm-dim{color:#c9bca3;}
.rm-foot{padding:7px 12px;font-size:10.5px;font-style:italic;color:#9a8f70;border-top:1px solid #cdbd97;background:#f3ecd8;line-height:1.5;}
.rm-foot:empty{display:none;}
.rm-root:fullscreen{border:none;margin:0;display:flex;flex-direction:column;}
.rm-root:fullscreen .rm-stage{flex:1;height:auto;}
.rm-root.rm-fs{position:fixed;inset:0;z-index:1000;margin:0;border:none;display:flex;flex-direction:column;}
.rm-root.rm-fs .rm-stage{flex:1;height:auto;}
.rm-lbl{font-family:'JetBrains Mono','Consolas',monospace;text-transform:uppercase;fill:${INK};paint-order:stroke;stroke:${PAPER};stroke-linejoin:round;pointer-events:none;}
.rm-lbl.hub{font-weight:700;}
.rm-arrow-lbl{font-family:'JetBrains Mono','Consolas',monospace;font-weight:700;text-transform:uppercase;fill:${INK};paint-order:stroke;stroke:${PAPER};stroke-linejoin:round;pointer-events:none;letter-spacing:.5px;}
@media (max-width:640px){
  .rm-stage{height:min(440px,92vw);}
  .rm-bar{gap:6px 10px;padding:7px 8px;}
  .rm-btn{font-size:10px;padding:4px 7px;}
  .rm-ibtn{min-width:26px;padding:4px 0;}
  .rm-cart{max-width:78%;padding:6px 9px 7px;}
  .rm-cart-t{font-size:11px;}
  .rm-toggle{font-size:10px;}
}`;
        const st = document.createElement('style');
        st.id = 'rm-styles';
        st.textContent = css;
        document.head.appendChild(st);
    }

    // ── Map instance ──────────────────────────────────────────────────────
    function create(container, options) {
        injectStyles();
        const opts = Object.assign({ baseUrl: '', nameFor: null, onClose: null }, options || {});
        const root = document.createElement('div');
        root.className = 'rm-root';
        root.innerHTML = `
            <div class="rm-bar">
                <label class="rm-toggle"><input type="checkbox" data-opt="weight"> Weight by frequency</label>
                <label class="rm-toggle" data-color-toggle><input type="checkbox" data-opt="color"> Color by airline</label>
                <button type="button" class="rm-btn" data-act="full" hidden>Show full map</button>
                <span class="rm-spacer"></span>
                <span class="rm-icons">
                <button type="button" class="rm-btn rm-ibtn" data-act="zin" title="Zoom in" aria-label="Zoom in">+</button>
                <button type="button" class="rm-btn rm-ibtn" data-act="zout" title="Zoom out" aria-label="Zoom out">&minus;</button>
                <button type="button" class="rm-btn rm-ibtn" data-act="reset" title="Reset view" aria-label="Reset view">&#10226;</button>
                <button type="button" class="rm-btn rm-ibtn" data-act="fs" title="Full screen" aria-label="Full screen">&#10530;</button>
                <button type="button" class="rm-btn rm-ibtn" data-act="close" title="Close map" aria-label="Close map">&#10005;</button>
                </span>
            </div>
            <div class="rm-stage">
                <svg role="img" aria-label="Route map"></svg>
                <div class="rm-cart"><button type="button" class="rm-cart-x" title="Hide key" aria-label="Hide key">&#8211;</button><div class="rm-cart-t"></div><div class="rm-cart-s"></div><div class="rm-cart-n"></div><div class="rm-key"></div></div>
                <div class="rm-tip" hidden></div>
                <div class="rm-msg" hidden></div>
            </div>
            <div class="rm-foot"></div>`;
        container.appendChild(root);
        const $ = s => root.querySelector(s);
        if (container.clientWidth && container.clientWidth < 560) root.querySelector('.rm-cart').classList.add('min');   // phones: title only; tap – to expand
        const stage = $('.rm-stage'), svgEl = $('svg'), tip = $('.rm-tip'), msg = $('.rm-msg'), foot = $('.rm-foot');
        const cart = $('.rm-cart'), fullBtn = $('[data-act="full"]'), colorToggle = $('[data-color-toggle]');

        const state = { weight: false, color: false, full: false, focus: null, data: null, split: null, view: null, info: null, k: 1, t: null };
        let zoom = null, gZoom = null, sized = { w: 0, h: 0 }, destroyed = false, renderToken = 0;

        function showMsg(text) { msg.textContent = text; msg.hidden = !text; }

        // ── controls
        root.addEventListener('change', e => {
            const o = e.target.dataset && e.target.dataset.opt;
            if (!o) return;
            state[o] = e.target.checked;
            draw(false);
        });
        root.addEventListener('click', e => {
            const btn = e.target.closest('[data-act]');
            if (btn) {
                const act = btn.dataset.act;
                if (act === 'close') { exitFs(); if (typeof opts.onClose === 'function') opts.onClose(); return; }
                if (act === 'fs') { toggleFs(); return; }
                if (act === 'full') { state.full = !state.full; state.focus = null; draw(true); return; }
                if (!zoom || !window.d3) return;
                const sel = window.d3.select(svgEl).transition().duration(300);
                if (act === 'zin') sel.call(zoom.scaleBy, 1.6);
                else if (act === 'zout') sel.call(zoom.scaleBy, 1 / 1.6);
                else if (act === 'reset') sel.call(zoom.transform, window.d3.zoomIdentity);
                return;
            }
            if (e.target.closest('.rm-cart-x')) { cart.classList.toggle('min'); return; }
        });
        function toggleFs() {
            if (document.fullscreenElement === root) { document.exitFullscreen(); return; }
            if (root.classList.contains('rm-fs')) { root.classList.remove('rm-fs'); return; }
            if (root.requestFullscreen) root.requestFullscreen().catch(() => root.classList.add('rm-fs'));
            else root.classList.add('rm-fs');
        }
        function exitFs() {
            if (document.fullscreenElement === root) document.exitFullscreen();
            root.classList.remove('rm-fs');
        }
        const ro = new ResizeObserver(() => {
            const w = stage.clientWidth, h = stage.clientHeight;
            if (!state.data || (Math.abs(w - sized.w) < 2 && Math.abs(h - sized.h) < 2)) return;
            clearTimeout(ro._t); ro._t = setTimeout(() => draw(true), 120);
        });
        ro.observe(stage);

        // ── render(): load what's needed, aggregate, draw
        async function render(input) {
            const token = ++renderToken;
            state.focus = null;
            showMsg('Unfolding the route map…');
            let base, coords;
            try {
                [base, coords] = await Promise.all([loadBase(), loadCoords(opts.baseUrl)]);
            } catch (err) {
                if (token !== renderToken || destroyed) return;
                console.error(err);
                showMsg(err.code === 'NO_COORDS'
                    ? 'Airport locations haven’t been added to the database yet, so this map can’t be drawn.'
                    : 'The map couldn’t be loaded. Please check your connection and try again.');
                return;
            }
            if (token !== renderToken || destroyed) return;
            state.base = base;
            state.input = input;
            state.data = aggregate(input.flights || [], coords, !!input.perDay);
            state.emph = new Set((input.emphasize || []).filter(c => coords.has(c)));
            state.split = splitOutliers(state.data, state.emph);
            if (!state.split.out.length) state.full = false;
            fullBtn.hidden = !state.split.out.length;
            colorToggle.hidden = state.data.airlineTotals.size < 2;
            if (colorToggle.hidden && state.color) { state.color = false; colorToggle.querySelector('input').checked = false; }
            const miss = [...state.data.missing].sort();
            foot.textContent = miss.length
                ? `${miss.length} airport${miss.length === 1 ? '' : 's'} not shown — no map location yet: ${miss.slice(0, 12).join(', ')}${miss.length > 12 ? ', …' : ''}.`
                : '';
            if (!state.data.routes.length) {
                svgEl.innerHTML = '';
                showMsg(miss.length ? 'None of these airports have a map location yet.' : 'No routes to map for these results.');
                fillCart();
                return;
            }
            showMsg('');
            draw(true);
        }

        // ── draw(refit): (re)build the SVG. refit = recompute projection + reset zoom.
        function draw(refit) {
            if (destroyed || !state.data || !state.data.routes.length || !window.d3) return;
            const d3 = window.d3;
            const W = stage.clientWidth || 800, H = stage.clientHeight || 560;
            sized = { w: W, h: H };
            const data = state.data, split = state.split;
            const useArrows = split.out.length && !state.full;
            const framed = useArrows ? split.core : data.airports;
            const outSet = new Set(useArrows ? split.out.map(a => a.code) : []);
            if (refit || !state.view || state.view.W !== W || state.view.H !== H || state.view.useArrows !== useArrows) {
                const pad = Math.max(28, Math.min(W, H) * 0.07);
                const box = [[pad + (W > 700 ? 40 : 0), pad + 10], [W - pad - (useArrows ? 40 : 0), H - pad - (useArrows ? 20 : 0)]];
                state.view = Object.assign(makeProjection(framed, box), { W, H, useArrows, box });
                state.k = 1; state.t = null;
            }
            const { proj, mode } = state.view;
            const path = d3.geoPath(proj);
            fullBtn.textContent = state.full ? 'Fit main network' : 'Show full map';

            // scales & colors
            const maxW = d3.max(data.routes, r => r.w) || 1;
            const width = r => state.weight ? 0.7 + 5.3 * Math.sqrt(r.w / maxW) : 1.4;
            const topAirlines = [...data.airlineTotals.entries()].sort((a, b) => b[1] - a[1]).slice(0, PALETTE.length).map(e => e[0]);
            const colorOf = r => !state.color ? ROUTE : (topAirlines.indexOf(r.top) >= 0 ? PALETTE[topAirlines.indexOf(r.top)] : OTHER);
            const maxA = d3.max(data.airports, a => a.w) || 1;
            const rad = a => 1.8 + 3.6 * Math.sqrt(a.w / maxA);
            const P = a => proj(a.lonlat);

            const svg = d3.select(svgEl);
            svg.selectAll('*').remove();
            svg.attr('viewBox', `0 0 ${W} ${H}`);
            const bg = svg.append('rect').attr('width', W).attr('height', H).attr('fill', OCEAN);
            gZoom = svg.append('g');
            const gBase = gZoom.append('g');
            if (mode === 'world') gBase.append('path').attr('d', path({ type: 'Sphere' })).attr('fill', OCEAN).attr('stroke', '#a99872').attr('stroke-width', 1).attr('vector-effect', 'non-scaling-stroke');
            gBase.append('path').attr('d', path(state.base.land)).attr('fill', PAPER).attr('stroke', '#8a7a5c').attr('stroke-width', 0.8).attr('vector-effect', 'non-scaling-stroke');
            if (state.base.lakes) gBase.append('path').attr('d', path(state.base.lakes)).attr('fill', OCEAN).attr('stroke', '#8a7a5c').attr('stroke-width', 0.5).attr('vector-effect', 'non-scaling-stroke');
            gBase.append('path').attr('d', path(state.base.states)).attr('fill', 'none').attr('stroke', '#c7b48a').attr('stroke-width', 0.6).attr('stroke-dasharray', '2,2').attr('vector-effect', 'non-scaling-stroke');
            gBase.append('path').attr('d', path(state.base.borders)).attr('fill', 'none').attr('stroke', '#a99872').attr('stroke-width', 0.8).attr('vector-effect', 'non-scaling-stroke');

            // routes
            const curve = (p, q) => {
                const dx = q[0] - p[0], dy = q[1] - p[1], len = Math.hypot(dx, dy) || 1;
                const bend = Math.min(0.14 * len, 90);
                const cx = (p[0] + q[0]) / 2 - dy / len * bend, cy = (p[1] + q[1]) / 2 + dx / len * bend;
                return `M${p[0]},${p[1]}Q${cx},${cy} ${q[0]},${q[1]}`;
            };
            const apByCode = new Map(data.airports.map(a => [a.code, a]));
            const shownRoutes = data.routes.filter(r => !outSet.has(r.a) && !outSet.has(r.b));
            const sortedRoutes = shownRoutes.slice().sort((x, y) => x.w - y.w);   // busy routes on top
            const gRoutes = gZoom.append('g').attr('fill', 'none').attr('stroke-linecap', 'round');
            const routeSel = gRoutes.selectAll('path.rm-r').data(sortedRoutes).join('path')
                .attr('class', 'rm-r')
                .attr('d', r => mode === 'world'
                    ? path({ type: 'LineString', coordinates: [apByCode.get(r.a).lonlat, apByCode.get(r.b).lonlat] })
                    : curve(P(apByCode.get(r.a)), P(apByCode.get(r.b))))
                .attr('stroke', colorOf).attr('stroke-width', width).attr('stroke-opacity', 0.78)
                .attr('vector-effect', 'non-scaling-stroke');
            const hitSel = gRoutes.selectAll('path.rm-h').data(sortedRoutes).join('path')
                .attr('class', 'rm-h').attr('d', function (r, i) { return routeSel.nodes()[i].getAttribute('d'); })
                .attr('stroke', 'transparent').attr('stroke-width', 10).attr('vector-effect', 'non-scaling-stroke')
                .style('cursor', 'pointer').style('pointer-events', 'stroke');

            // off-page arrows for far-flung cities
            const gArrows = gZoom.append('g');
            const arrowGroups = useArrows ? buildArrowGroups(split.out, state.view, W, H) : [];
            arrowGroups.forEach(g => {
                const anchor = g.anchor, ang = g.angle;
                const feeders = new Map();   // core airport -> routes into this group
                data.routes.forEach(r => {
                    const inA = g.codes.has(r.a), inB = g.codes.has(r.b);
                    if (inA === inB) return;   // neither, or both far-flung (not drawn in this view)
                    const coreCode = inA ? r.b : r.a;
                    if (!feeders.has(coreCode)) feeders.set(coreCode, []);
                    feeders.get(coreCode).push(r);
                });
                g.feeders = feeders;
                feeders.forEach((rs, coreCode) => {
                    const p = P(apByCode.get(coreCode));
                    const merged = { w: rs.reduce((s, r) => s + r.w, 0), top: rs.slice().sort((x, y) => y.w - x.w)[0].top, a: coreCode, b: '…', byAirline: mergeAirlines(rs), arrow: g };
                    gArrows.append('path').attr('d', curve(p, anchor)).attr('fill', 'none')
                        .attr('stroke', colorOf(merged)).attr('stroke-width', width(merged)).attr('stroke-opacity', 0.78)
                        .attr('stroke-dasharray', '5,3').attr('vector-effect', 'non-scaling-stroke').attr('stroke-linecap', 'round')
                        .datum(merged);
                });
                const head = gArrows.append('path')
                    .attr('class', 'rm-head')
                    .attr('d', 'M0,0 L-11,-6 L-8,0 L-11,6 Z')
                    .attr('fill', INK)
                    .attr('transform', `translate(${anchor[0]},${anchor[1]}) rotate(${ang * 180 / Math.PI})`);
                head.datum({ arrowGroup: g });
                const lbl = gArrows.append('text').attr('class', 'rm-arrow-lbl')
                    .attr('x', anchor[0]).attr('y', anchor[1]).text(g.label);
                g.labelSel = lbl; g.headSel = head;
            });

            // airports + labels
            const shownAirports = data.airports.filter(a => !outSet.has(a.code));
            const gDots = gZoom.append('g');
            const emph = state.emph || new Set();
            const dotSel = gDots.selectAll('circle').data(shownAirports.slice().sort((x, y) => (emph.has(x.code) - emph.has(y.code)) || (x.w - y.w))).join('circle')
                .attr('cx', a => P(a)[0]).attr('cy', a => P(a)[1])
                .attr('fill', a => emph.has(a.code) ? PAPER : INK).attr('stroke', a => emph.has(a.code) ? INK : PAPER)
                .attr('stroke-width', a => emph.has(a.code) ? 2.4 : 1).attr('vector-effect', 'non-scaling-stroke')
                .style('cursor', 'pointer');
            const ranked = shownAirports.slice().sort((x, y) => (emph.has(y.code) - emph.has(x.code)) || (y.w - x.w));
            const hubCount = Math.min(8, Math.max(1, Math.round(ranked.length * 0.08)));
            const hubSet = new Set(ranked.slice(0, hubCount).map(a => a.code));
            emph.forEach(c => hubSet.add(c));
            const gLabels = gZoom.append('g');
            const lblSel = gLabels.selectAll('text').data(ranked).join('text')
                .attr('class', a => 'rm-lbl' + (hubSet.has(a.code) ? ' hub' : ''))
                .text(a => cityOf(a.code, opts.nameFor));

            let neighbors = new Set();   // airports linked to the focused (clicked) airport

            // ── zoom
            zoom = d3.zoom().scaleExtent([0.6, 60])
                .on('zoom', ev => {
                    state.t = ev.transform; state.k = ev.transform.k;
                    gZoom.attr('transform', ev.transform);
                    sizeMarks();
                    hideTip();
                })
                .on('end', () => declutter());
            svg.call(zoom).on('dblclick.zoom', null);
            if (state.t && !refit) svg.call(zoom.transform, state.t);

            function sizeMarks() {
                const k = state.k;
                dotSel.attr('r', a => (emph.has(a.code) ? Math.max(rad(a), 4.5) : rad(a)) / Math.sqrt(k) * (state.focus && state.focus !== a.code && !neighbors.has(a.code) ? 0.8 : 1));
                lblSel.attr('font-size', a => (hubSet.has(a.code) ? 11.5 : 9.5) / k).attr('stroke-width', 3 / k);
                arrowGroups.forEach(g => {
                    g.headSel.attr('transform', `translate(${g.anchor[0]},${g.anchor[1]}) rotate(${g.angle * 180 / Math.PI}) scale(${1 / k})`);
                    g.labelSel.attr('font-size', 10.5 / k).attr('stroke-width', 3 / k);
                    placeArrowLabel(g, k);
                });
            }
            function placeArrowLabel(g, k) {
                const c = Math.cos(g.angle), s = Math.sin(g.angle);
                const off = 14 / k;
                const anchorText = c > 0.35 ? 'end' : (c < -0.35 ? 'start' : 'middle');
                const dx = c > 0.35 ? -off : (c < -0.35 ? off : 0);
                const dy = s > 0.35 ? -off * 1.1 : (s < -0.35 ? off * 1.6 : (anchorText === 'middle' ? 0 : -off * 0.9));
                g.labelSel.attr('text-anchor', anchorText).attr('x', g.anchor[0] + dx).attr('y', g.anchor[1] + dy);
            }

            // Labels shown greedily by importance without overlapping, at the current zoom
            function declutter() {
                const t = state.t || d3.zoomIdentity, k = t.k;
                const placed = [];
                if (!cart.hidden) {
                    const cr = cart.getBoundingClientRect(), sr = stage.getBoundingClientRect();
                    if (cr.width) placed.push({ x: cr.left - sr.left, y: cr.top - sr.top, w: cr.width, h: cr.height });
                }
                arrowGroups.forEach(g => {
                    const b = g.labelSel.node().getBBox();
                    placed.push(screenBox(b, t));
                });
                const overlaps = r => placed.some(q => r.x < q.x + q.w && r.x + r.w > q.x && r.y < q.y + q.h && r.y + r.h > q.y);
                lblSel.each(function (a) {
                    const el = d3.select(this);
                    const p = P(a), sx = t.applyX(p[0]), sy = t.applyY(p[1]);
                    const show = !state.focus || state.focus === a.code || neighbors.has(a.code);
                    if (!show || sx < -40 || sx > W + 40 || sy < -20 || sy > H + 20) { el.attr('display', 'none'); return; }
                    const fs = hubSet.has(a.code) ? 11.5 : 9.5;
                    const wTxt = (this.textContent.length * fs * 0.62) + 2, hTxt = fs + 2;
                    const r = rad(a) / Math.sqrt(k) * k + 3;
                    const tries = [
                        { x: sx + r, y: sy - hTxt / 2, anchor: 'start', dx: r, dy: fs * 0.35 },
                        { x: sx - r - wTxt, y: sy - hTxt / 2, anchor: 'end', dx: -r, dy: fs * 0.35 },
                        { x: sx - wTxt / 2, y: sy - r - hTxt, anchor: 'middle', dx: 0, dy: -r - 2 },
                        { x: sx - wTxt / 2, y: sy + r, anchor: 'middle', dx: 0, dy: r + fs }
                    ];
                    const inside = tr => tr.x >= 2 && tr.x + wTxt <= W - 2 && tr.y >= 2 && tr.y + hTxt <= H - 2;
                    let fit = tries.find(tr => inside(tr) && !overlaps({ x: tr.x, y: tr.y, w: wTxt, h: hTxt }));
                    if (!fit && emph.has(a.code)) fit = tries.find(inside) || tries[0];   // featured airports always labeled
                    if (!fit) { el.attr('display', 'none'); return; }
                    placed.push({ x: fit.x, y: fit.y, w: wTxt, h: hTxt });
                    el.attr('display', null).attr('text-anchor', fit.anchor)
                        .attr('x', p[0] + fit.dx / k).attr('y', p[1] + fit.dy / k);
                });
            }
            function screenBox(b, t) { return { x: t.applyX(b.x), y: t.applyY(b.y), w: b.width * t.k, h: b.height * t.k }; }

            // ── focus (click an airport) & tooltips
            function applyFocus() {
                neighbors = new Set();
                if (state.focus) data.routes.forEach(r => { if (r.a === state.focus) neighbors.add(r.b); if (r.b === state.focus) neighbors.add(r.a); });
                const on = r => !state.focus || r.a === state.focus || r.b === state.focus;
                routeSel.attr('stroke-opacity', r => on(r) ? 0.85 : 0.08);
                gArrows.selectAll('path:not(.rm-head)').attr('stroke-opacity', m => (!state.focus || m.a === state.focus) ? 0.85 : 0.08);
                dotSel.attr('fill-opacity', a => (!state.focus || a.code === state.focus || neighbors.has(a.code)) ? 1 : 0.25);
                sizeMarks(); declutter();
            }
            dotSel.on('click', (ev, a) => { ev.stopPropagation(); state.focus = state.focus === a.code ? null : a.code; applyFocus(); });
            bg.on('click', () => { if (state.focus) { state.focus = null; applyFocus(); } });
            gBase.on('click', () => { if (state.focus) { state.focus = null; applyFocus(); } });

            const unit = state.input && state.input.perDay ? (state.input.perDayLabel || 'flights that day') : 'weekly flights';
            const airlineLines = m => {
                const list = [...m.entries()].sort((x, y) => y[1] - x[1]);
                if (list.length < 2) return '';
                return '<br>' + list.slice(0, 5).map(([n, v]) => `<span class="rm-dim">${escH(n)}: ${fmt(v)}</span>`).join('<br>') + (list.length > 5 ? `<br><span class="rm-dim">+${list.length - 5} more</span>` : '');
            };
            hitSel.on('mousemove', (ev, r) => {
                const onlyAirline = r.byAirline.size === 1 ? ` &middot; ${escH(r.top)}` : '';
                showTip(ev, `<b>${escH(cityOf(r.a, opts.nameFor))} (${r.a}) ⇄ ${escH(cityOf(r.b, opts.nameFor))} (${r.b})</b><br>${fmt(r.w)} ${unit}${onlyAirline}${airlineLines(r.byAirline)}`);
            }).on('mouseleave', hideTip);
            dotSel.on('mousemove', (ev, a) => {
                const nm = (opts.nameFor && opts.nameFor(a.code)) || a.code;
                showTip(ev, `<b>${escH(nm)}</b><br>${fmt(a.w)} ${unit} in &amp; out &middot; ${a.routes} route${a.routes === 1 ? '' : 's'}<br><span class="rm-dim">Click to highlight its routes</span>`);
            }).on('mouseleave', hideTip);
            gArrows.selectAll('path:not(.rm-head)').on('mousemove', (ev, m) => {
                const g = m.arrow;
                const names = [...g.codes].map(c => `${cityOf(c, opts.nameFor)} (${c})`);
                showTip(ev, `<b>${escH(cityOf(m.a, opts.nameFor))} (${m.a}) → ${escH(joinNames(names))}</b><br>${fmt(m.w)} ${unit}${airlineLines(m.byAirline)}<br><span class="rm-dim">Off the map — use Show full map</span>`);
            }).on('mouseleave', hideTip).style('cursor', 'pointer');

            sizeMarks();
            declutter();
            if (state.focus) applyFocus();
            fillCart({ unit, topAirlines, maxW, width, shownRoutes: shownRoutes.length, shownAirports: shownAirports.length });
        }

        function buildArrowGroups(out, view, W, H) {
            const d3 = window.d3, proj = view.proj, c = view.center;
            const C = proj(c);
            const items = out.map(a => {
                const step = proj(d3.geoInterpolate(c, a.lonlat)(0.04));
                return { a, angle: Math.atan2(step[1] - C[1], step[0] - C[0]) };
            }).sort((x, y) => x.angle - y.angle);
            const groups = [];
            items.forEach(it => {
                const g = groups.find(gr => Math.abs(angDiff(gr.angle, it.angle)) <= ARROW_GROUP_DEG * Math.PI / 180);
                if (g) { g.items.push(it); g.angle = meanAngle(g.items.map(i => i.angle)); }
                else groups.push({ items: [it], angle: it.angle });
            });
            const inset = 26;
            return groups.map(g => {
                const anchor = rayToBox(C, g.angle, [inset, inset], [W - inset, H - inset]);
                const sorted = g.items.slice().sort((x, y) => y.a.w - x.a.w);
                const names = sorted.map(i => cityOf(i.a.code, opts.nameFor));
                return { angle: g.angle, anchor, codes: new Set(g.items.map(i => i.a.code)), label: joinNames(names) };
            });
        }
        function angDiff(a, b) { let d = a - b; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; }
        function meanAngle(list) { let x = 0, y = 0; list.forEach(a => { x += Math.cos(a); y += Math.sin(a); }); return Math.atan2(y, x); }
        function rayToBox(o, ang, min, max) {
            const dx = Math.cos(ang), dy = Math.sin(ang);
            let t = Infinity;
            if (dx > 1e-6) t = Math.min(t, (max[0] - o[0]) / dx);
            if (dx < -1e-6) t = Math.min(t, (min[0] - o[0]) / dx);
            if (dy > 1e-6) t = Math.min(t, (max[1] - o[1]) / dy);
            if (dy < -1e-6) t = Math.min(t, (min[1] - o[1]) / dy);
            if (!isFinite(t) || t < 0) t = 0;
            return [o[0] + dx * t, o[1] + dy * t];
        }
        function mergeAirlines(rs) {
            const m = new Map();
            rs.forEach(r => r.byAirline.forEach((v, k) => m.set(k, (m.get(k) || 0) + v)));
            return m;
        }

        function fillCart(info) {
            const input = state.input || {}, data = state.data;
            $('.rm-cart-t').textContent = (input.title || 'Route map');
            $('.rm-cart-s').textContent = input.subtitle || '';
            const n = $('.rm-cart-n'), key = $('.rm-key');
            if (!data || !info) { n.textContent = ''; key.innerHTML = ''; return; }
            const unit = info.unit;
            n.textContent = `${fmt(data.airports.length)} airports · ${fmt(data.routes.length)} routes · ${fmt(data.total)} ${unit}`;
            let html = '';
            if (state.weight) {
                const samples = [1, 0.35, 0.08].map(f => Math.max(1, Math.round(info.maxW * f)));
                [...new Set(samples)].forEach(v => {
                    const wpx = info.width({ w: v });
                    html += `<span class="rm-sw"><i style="height:${wpx.toFixed(1)}px;background:${state.color ? INK : ROUTE}"></i></span><span>${fmt(v)} ${unit}</span>`;
                });
            }
            if (state.color) {
                info.topAirlines.forEach((a, i) => { html += `<span class="rm-sw"><i style="height:3px;background:${PALETTE[i]}"></i></span><span>${escH(a)}</span>`; });
                if (data.airlineTotals.size > info.topAirlines.length) html += `<span class="rm-sw"><i style="height:3px;background:${OTHER}"></i></span><span>Other airlines</span>`;
            }
            key.innerHTML = html;
        }

        function showTip(ev, html) {
            const rect = stage.getBoundingClientRect();
            tip.innerHTML = html; tip.hidden = false;
            let x = ev.clientX - rect.left + 14, y = ev.clientY - rect.top + 14;
            const tw = tip.offsetWidth, th = tip.offsetHeight;
            if (x + tw > rect.width - 6) x = ev.clientX - rect.left - tw - 14;
            if (y + th > rect.height - 6) y = ev.clientY - rect.top - th - 14;
            tip.style.left = Math.max(4, x) + 'px'; tip.style.top = Math.max(4, y) + 'px';
        }
        function hideTip() { tip.hidden = true; }

        return {
            root,
            render,
            message(text) { showMsg(text); },
            destroy() { destroyed = true; ro.disconnect(); exitFs(); root.remove(); }
        };
    }

    window.RouteMap = { create, loadCoords, config: CFG, _aggregate: aggregate };
})();
