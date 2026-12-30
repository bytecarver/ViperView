// Tacview ACMI 2.x text parser (format: https://www.tacview.net/documentation/acmi/en/)
// Works in the browser (window.AcmiParser) and in Node (module.exports) for testing.
(function (root) {
  "use strict";

  const TELEMETRY_KEYS = new Set([
    "IAS", "CAS", "TAS", "Mach", "AOA", "AOS", "AGL", "HDG", "HDM",
    "LongitudinalGForce", "VerticalGForce", "LateralGForce",
    "FuelWeight", "Throttle", "Health", "LockedTarget",
  ]);
  const STRING_KEYS = new Set(["Type", "Name", "CallSign", "Pilot", "Coalition", "Color", "Country", "Group"]);

  // Split on commas that are not escaped with a backslash, then unescape.
  function splitProps(s) {
    const out = [];
    let cur = "";
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === "\\" && i + 1 < s.length) { cur += s[++i]; continue; }
      if (c === ",") { out.push(cur); cur = ""; continue; }
      cur += c;
    }
    out.push(cur);
    return out;
  }

  function newObject(id, t) {
    return {
      id, firstT: t, removedT: null,
      props: {},                // latest string props (Type, Name, ...)
      t: [], lon: [], lat: [], alt: [], roll: [], pitch: [], yaw: [],
      hasOrientation: false,
      _last: [NaN, NaN, NaN, NaN, NaN, NaN],
      telemetry: {},            // key -> {t:[], v:[]}
    };
  }

  function parse(text) {
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const rawLines = text.split(/\r?\n/);
    const header = {};
    const events = [];
    const objects = new Map();
    let refLon = 0, refLat = 0;
    let t = null;
    let minT = Infinity, maxT = -Infinity;

    // Objects may be declared before the first "#" frame; they start at the first frame time.
    for (const l of rawLines) { if (l[0] === "#") { t = parseFloat(l.slice(1)); break; } }
    if (t === null || isNaN(t)) t = 0;

    for (let i = 0; i < rawLines.length; i++) {
      let line = rawLines[i];
      while (line.endsWith("\\") && i + 1 < rawLines.length) line = line.slice(0, -1) + "\n" + rawLines[++i];
      if (!line) continue;
      const c0 = line[0];
      if (c0 === "#") {
        t = parseFloat(line.slice(1));
        if (t < minT) minT = t;
        if (t > maxT) maxT = t;
        continue;
      }
      if (c0 === "-") {
        const o = objects.get(line.slice(1).trim());
        if (o) o.removedT = t;
        continue;
      }
      if (line.startsWith("FileType=") || line.startsWith("FileVersion=")) {
        const [k, v] = line.split("=");
        header[k] = v;
        continue;
      }
      if (c0 === "/" && line[1] === "/") continue; // comment

      const comma = line.indexOf(",");
      if (comma < 0) continue;
      const id = line.slice(0, comma);
      const props = splitProps(line.slice(comma + 1));

      if (id === "0") {
        for (const p of props) {
          const eq = p.indexOf("=");
          if (eq < 0) continue;
          const k = p.slice(0, eq), v = p.slice(eq + 1);
          if (k === "Event") {
            const parts = v.split("|");
            events.push({ t, type: parts[0], ids: parts.slice(1, -1).filter(Boolean), text: parts[parts.length - 1] || "" });
          } else {
            header[k] = v;
            if (k === "ReferenceLongitude") refLon = parseFloat(v) || 0;
            if (k === "ReferenceLatitude") refLat = parseFloat(v) || 0;
          }
        }
        continue;
      }

      let o = objects.get(id);
      if (!o) { o = newObject(id, t); objects.set(id, o); }

      for (const p of props) {
        const eq = p.indexOf("=");
        if (eq < 0) continue;
        const k = p.slice(0, eq), v = p.slice(eq + 1);
        if (k === "T") {
          const f = v.split("|");
          const L = o._last;
          const num = (s, idx) => { if (s === undefined || s === "") return L[idx]; const n = parseFloat(s); return isNaN(n) ? L[idx] : n; };
          let lon, lat, alt, roll = L[3], pitch = L[4], yaw = L[5];
          lon = num(f[0], 0); lat = num(f[1], 1); alt = num(f[2], 2);
          if (f.length === 6 || f.length === 9) {
            roll = num(f[3], 3); pitch = num(f[4], 4); yaw = num(f[5], 5);
            o.hasOrientation = true;
          }
          L[0] = lon; L[1] = lat; L[2] = alt; L[3] = roll; L[4] = pitch; L[5] = yaw;
          if (isNaN(lon) || isNaN(lat) || isNaN(alt)) continue;
          const n = o.t.length;
          if (n && o.t[n - 1] === t) { // two updates in the same frame: keep the newest
            o.t.pop(); o.lon.pop(); o.lat.pop(); o.alt.pop(); o.roll.pop(); o.pitch.pop(); o.yaw.pop();
          }
          o.t.push(t); o.lon.push(lon + refLon); o.lat.push(lat + refLat); o.alt.push(alt);
          o.roll.push(roll); o.pitch.push(pitch); o.yaw.push(yaw);
        } else if (STRING_KEYS.has(k)) {
          o.props[k] = v;
        } else if (TELEMETRY_KEYS.has(k)) {
          const val = k === "LockedTarget" ? v : parseFloat(v);
          let s = o.telemetry[k];
          if (!s) s = o.telemetry[k] = { t: [], v: [] };
          const n = s.t.length;
          if (n && s.t[n - 1] === t) s.v[n - 1] = val; else { s.t.push(t); s.v.push(val); }
        }
      }
    }

    for (const o of objects.values()) delete o._last;
    if (!isFinite(minT)) { minT = 0; maxT = 0; }
    return { header, events, objects: [...objects.values()].filter((o) => o.t.length > 0), minT, maxT };
  }

  // Last sample at or before time t (binary search). Returns undefined before the first sample.
  function sampleAt(series, t) {
    if (!series || !series.t.length || t < series.t[0]) return undefined;
    let lo = 0, hi = series.t.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (series.t[mid] <= t) lo = mid; else hi = mid - 1; }
    return series.v[lo];
  }

  const api = { parse, sampleAt };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.AcmiParser = api;
})(typeof window !== "undefined" ? window : globalThis);
