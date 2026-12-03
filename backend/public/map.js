// Owner live map. Draws routes, stops, recent trails and buses on a canvas (Web Mercator). Street tiles are optional:
// they appear only when the server is configured with MAP_TILE_URL. Without them the map shows routes and buses on a plain grid.
window.FleetMap = (function () {
  const TILE = 256;
  const DEFAULT_VIEW = { lat: -26.5, lng: 31.5, zoom: 9 };
  const STATUS_LABEL = { moving: 'Moving', stationary: 'Stationary', offline: 'Offline', no_signal: 'No signal' };

  let el;
  let canvas;
  let tilesEl;
  let infoEl;
  let noteEl;
  let attrEl;
  let data = { buses: [], routes: {}, tileUrl: null, attribution: null };
  let view = { ...DEFAULT_VIEW };
  let userMoved = false;
  let selectedId = null;
  const tileImgs = new Map();

  const css = (name, fallback) => getComputedStyle(el).getPropertyValue(name).trim() || fallback;
  const size = () => ({ w: el.clientWidth || 600, h: el.clientHeight || 420 });
  const worldSize = (z) => TILE * 2 ** z;

  function toWorld(lat, lng, z) {
    const s = worldSize(z);
    const sin = Math.sin((lat * Math.PI) / 180);
    return { x: ((lng + 180) / 360) * s, y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * s };
  }
  function fromWorld(x, y, z) {
    const s = worldSize(z);
    return { lng: (x / s) * 360 - 180, lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / s))) * 180) / Math.PI };
  }
  function toScreen(lat, lng) {
    const { w, h } = size();
    const p = toWorld(lat, lng, view.zoom);
    const c = toWorld(view.lat, view.lng, view.zoom);
    return { x: p.x - c.x + w / 2, y: p.y - c.y + h / 2 };
  }

  function allPoints() {
    const pts = [];
    for (const b of data.buses) {
      if (b.lastLocation) pts.push([b.lastLocation.latitude, b.lastLocation.longitude]);
      for (const t of b.trail) pts.push([t.lat, t.lng]);
    }
    for (const r of Object.values(data.routes)) for (const s of r.stops) pts.push([s.lat, s.lng]);
    return pts;
  }

  function fit() {
    const pts = allPoints();
    userMoved = false;
    if (pts.length === 0) { view = { ...DEFAULT_VIEW }; return; }
    const lats = pts.map((p) => p[0]);
    const lngs = pts.map((p) => p[1]);
    const mid = { lat: (Math.min(...lats) + Math.max(...lats)) / 2, lng: (Math.min(...lngs) + Math.max(...lngs)) / 2 };
    const { w, h } = size();
    let zoom = 14;
    for (; zoom > 2; zoom--) {
      const a = toWorld(Math.max(...lats), Math.min(...lngs), zoom);
      const b = toWorld(Math.min(...lats), Math.max(...lngs), zoom);
      if (b.x - a.x <= w - 120 && b.y - a.y <= h - 120) break;
    }
    view = { ...mid, zoom };
  }

  function statusColor(status) {
    if (status === 'moving') return css('--brand', '#0a6e4f');
    if (status === 'stationary') return css('--warn', '#b54708');
    return css('--muted', '#5b6770');
  }

  function drawTiles() {
    const url = data.tileUrl;
    if (!url) { tilesEl.replaceChildren(); tileImgs.clear(); return; }
    const { w, h } = size();
    const z = Math.min(Math.max(Math.round(view.zoom), 1), 19);
    const c = toWorld(view.lat, view.lng, z);
    const x0 = Math.floor((c.x - w / 2) / TILE);
    const x1 = Math.floor((c.x + w / 2) / TILE);
    const y0 = Math.max(Math.floor((c.y - h / 2) / TILE), 0);
    const y1 = Math.min(Math.floor((c.y + h / 2) / TILE), 2 ** z - 1);
    const wanted = new Set();
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const wrapped = ((x % 2 ** z) + 2 ** z) % 2 ** z;
        const key = `${z}/${x}/${y}`;
        wanted.add(key);
        let img = tileImgs.get(key);
        if (!img) {
          img = new Image();
          img.alt = '';
          img.draggable = false;
          img.referrerPolicy = 'no-referrer';
          img.src = url.replace('{z}', z).replace('{x}', wrapped).replace('{y}', y);
          tileImgs.set(key, img);
          tilesEl.append(img);
        }
        img.style.left = `${Math.round(x * TILE - c.x + w / 2)}px`;
        img.style.top = `${Math.round(y * TILE - c.y + h / 2)}px`;
      }
    }
    for (const [key, img] of tileImgs) if (!wanted.has(key)) { img.remove(); tileImgs.delete(key); }
  }

  function draw() {
    if (!el) return;
    const { w, h } = size();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    drawTiles();

    if (!data.tileUrl) {
      g.strokeStyle = css('--line', '#d9dde1');
      g.lineWidth = 1;
      for (let x = 0; x < w; x += 64) { g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, h); g.stroke(); }
      for (let y = 0; y < h; y += 64) { g.beginPath(); g.moveTo(0, y + 0.5); g.lineTo(w, y + 0.5); g.stroke(); }
    }

    const ink = css('--ink', '#15202b');
    g.font = '11px system-ui, sans-serif';
    for (const r of Object.values(data.routes)) {
      if (r.stops.length > 1) {
        g.strokeStyle = css('--brand', '#0a6e4f');
        g.globalAlpha = 0.45;
        g.lineWidth = 3;
        g.beginPath();
        r.stops.forEach((s, i) => { const p = toScreen(s.lat, s.lng); if (i) g.lineTo(p.x, p.y); else g.moveTo(p.x, p.y); });
        g.stroke();
        g.globalAlpha = 1;
      }
      for (const s of r.stops) {
        const p = toScreen(s.lat, s.lng);
        g.fillStyle = css('--card', '#fff');
        g.strokeStyle = ink;
        g.lineWidth = 2;
        g.beginPath(); g.arc(p.x, p.y, 4, 0, 7); g.fill(); g.stroke();
        label(g, s.name, p.x + 7, p.y + 4, ink, false);
      }
    }

    for (const b of data.buses) {
      const color = statusColor(b.status);
      if (b.trail.length > 1) {
        g.strokeStyle = color;
        g.lineWidth = 2;
        g.globalAlpha = 0.8;
        g.beginPath();
        b.trail.forEach((t, i) => { const p = toScreen(t.lat, t.lng); if (i) g.lineTo(p.x, p.y); else g.moveTo(p.x, p.y); });
        g.stroke();
        g.globalAlpha = 1;
      }
    }
    const positions = {};
    for (const b of data.buses) {
      if (!b.lastLocation) continue;
      const p = toScreen(b.lastLocation.latitude, b.lastLocation.longitude);
      positions[b.busId] = { x: Math.round(p.x), y: Math.round(p.y) };
      g.fillStyle = statusColor(b.status);
      g.strokeStyle = '#fff';
      g.lineWidth = 2.5;
      g.beginPath(); g.arc(p.x, p.y, 9, 0, 7); g.fill(); g.stroke();
      if (b.busId === selectedId) {
        g.strokeStyle = ink;
        g.lineWidth = 2;
        g.beginPath(); g.arc(p.x, p.y, 14, 0, 7); g.stroke();
      }
      label(g, b.registration, p.x, p.y - 16, ink, true);
    }
    el.dataset.busPositions = JSON.stringify(positions);
  }

  function label(g, text, x, y, ink, centered) {
    g.font = `${centered ? 'bold ' : ''}11px system-ui, sans-serif`;
    const tw = g.measureText(text).width;
    const lx = centered ? x - tw / 2 : x;
    g.fillStyle = css('--card', '#fff');
    g.globalAlpha = 0.85;
    g.fillRect(lx - 2, y - 10, tw + 4, 14);
    g.globalAlpha = 1;
    g.fillStyle = ink;
    g.fillText(text, lx, y);
  }

  function ago(iso) {
    const s = Math.round((Date.now() - new Date(iso)) / 1000);
    return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
  }

  function showInfo(b) {
    if (!b) { infoEl.replaceChildren(); return; }
    const l = b.lastLocation;
    const line = (t) => Object.assign(document.createElement('div'), { textContent: t });
    infoEl.replaceChildren(
      Object.assign(document.createElement('strong'), { textContent: `${b.registration}: ${STATUS_LABEL[b.status] ?? b.status}` }),
      line(`${b.route} (${b.direction}) | ${b.onBoard} on board`),
      line(`Driver ${b.driver ?? '-'} | Conductor ${b.conductor ?? '-'}`),
      line(l ? `Last seen ${ago(l.recordedAt)}${l.speedKmh != null ? ` at ${Math.round(l.speedKmh)} km/h` : ''}` : 'No position received yet'),
    );
    if (l) {
      infoEl.append(Object.assign(document.createElement('a'), {
        href: `https://www.openstreetmap.org/?mlat=${l.latitude}&mlon=${l.longitude}#map=15/${l.latitude}/${l.longitude}`,
        target: '_blank', rel: 'noopener noreferrer', textContent: 'Open this position in OpenStreetMap',
      }));
    }
  }

  function updateNote() {
    const missing = data.buses.filter((b) => !b.lastLocation).map((b) => b.registration);
    const parts = [];
    if (data.buses.length === 0) parts.push('No buses are running right now.');
    if (missing.length) parts.push(`Waiting for a position from: ${missing.join(', ')}.`);
    if (!data.tileUrl) parts.push('Street map is not configured, so routes and buses are shown on a plain grid.');
    noteEl.textContent = parts.join(' ');
    attrEl.textContent = data.tileUrl ? (data.attribution ?? '') : '';
    attrEl.classList.toggle('hidden', !(data.tileUrl && data.attribution));
  }

  function zoomBy(delta) {
    userMoved = true;
    view.zoom = Math.min(Math.max(view.zoom + delta, 2), 18);
    draw();
  }

  function mount(container) {
    el = container;
    el.classList.add('map-wrap');
    canvas = document.createElement('canvas');
    tilesEl = Object.assign(document.createElement('div'), { className: 'map-tiles' });
    const controls = Object.assign(document.createElement('div'), { className: 'map-controls' });
    for (const [text, title, fn] of [['+', 'Zoom in', () => zoomBy(1)], ['-', 'Zoom out', () => zoomBy(-1)], ['Fit', 'Show all buses and routes', () => { fit(); draw(); }]]) {
      controls.append(Object.assign(document.createElement('button'), { type: 'button', textContent: text, title, className: 'secondary', onclick: fn }));
    }
    attrEl = Object.assign(document.createElement('div'), { className: 'map-attr hidden' });
    el.replaceChildren(tilesEl, canvas, controls, attrEl);
    infoEl = Object.assign(document.createElement('div'), { className: 'map-info' });
    noteEl = Object.assign(document.createElement('p'), { className: 'muted' });
    el.after(infoEl, noteEl);

    let drag = null;
    canvas.addEventListener('pointerdown', (e) => { canvas.setPointerCapture(e.pointerId); drag = { x: e.clientX, y: e.clientY, moved: false }; });
    canvas.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      userMoved = true;
      const c = toWorld(view.lat, view.lng, view.zoom);
      const n = fromWorld(c.x - dx, c.y - dy, view.zoom);
      view.lat = Math.max(Math.min(n.lat, 85), -85);
      view.lng = n.lng;
      drag.x = e.clientX;
      drag.y = e.clientY;
      draw();
    });
    canvas.addEventListener('pointerup', (e) => {
      if (drag && !drag.moved) {
        const r = canvas.getBoundingClientRect();
        const hit = data.buses.find((b) => b.lastLocation && Math.hypot(toScreen(b.lastLocation.latitude, b.lastLocation.longitude).x - (e.clientX - r.left), toScreen(b.lastLocation.latitude, b.lastLocation.longitude).y - (e.clientY - r.top)) < 16);
        selectedId = hit ? hit.busId : null;
        showInfo(hit);
        draw();
      }
      drag = null;
    });
    canvas.addEventListener('wheel', (e) => { e.preventDefault(); zoomBy(e.deltaY < 0 ? 1 : -1); }, { passive: false });
    if (window.ResizeObserver) new ResizeObserver(() => draw()).observe(el);
    updateNote();
    draw();
  }

  function update(next) {
    data = { buses: next.buses, routes: next.routes, tileUrl: next.tileUrl ?? null, attribution: next.attribution ?? null };
    if (!userMoved) fit();
    const sel = data.buses.find((b) => b.busId === selectedId);
    if (!sel) selectedId = null;
    showInfo(sel);
    updateNote();
    draw();
  }

  return { mount, update };
})();
