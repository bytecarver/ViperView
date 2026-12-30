/* BMS replay viewer: plays Tacview ACMI recordings on a CesiumJS globe with free cameras. */
(function () {
  "use strict";
  const C = Cesium;
  const $ = (id) => document.getElementById(id);

  // ---------- settings ----------
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* ignore */ } },
  };
  const ionToken = (store.get("bmsReplay.ionToken") || "").trim();
  // Terrain: Cesium World Terrain with an ion token, otherwise Esri's public World Elevation (no key needed).
  // Without terrain the map is a flat sheet at sea level and ground units float at their real altitude.
  const HAS_TERRAIN = true;
  const ESRI_ELEVATION = "https://elevation3d.arcgis.com/arcgis/rest/services/WorldElevation3D/Terrain3D/ImageServer";
  // Tacview altitudes are above mean sea level. Cesium World Terrain heights are above the WGS84 ellipsoid
  // (over Korea the geoid is roughly 25-30 m above it); Esri's elevation heights are above sea level already.
  const GEOID_OFFSET_M = ionToken ? 26 : 0;
  const FT = 3.28084;

  // Brave Shields (and some privacy add-ons) add random noise to canvas pixels; Cesium draws label text on a
  // canvas, so the labels get black dots. Detect it by drawing a white square and reading it back.
  function canvasIsNoisy() {
    try {
      const cv = document.createElement("canvas"); cv.width = cv.height = 16;
      const g = cv.getContext("2d", { willReadFrequently: true });
      g.fillStyle = "#fff"; g.fillRect(0, 0, 16, 16);
      return g.getImageData(0, 0, 16, 16).data.some((v) => v !== 255);
    } catch { return false; }
  }
  if (canvasIsNoisy()) $("canvas-noise").classList.remove("hidden");

  // ---------- viewer ----------
  if (ionToken) C.Ion.defaultAccessToken = ionToken;
  const esri = C.ImageryLayer.fromProviderAsync(
    C.ArcGisMapServerImageryProvider.fromUrl("https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer")
  );
  const viewer = new C.Viewer("cesium", {
    baseLayer: ionToken ? C.ImageryLayer.fromWorldImagery() : esri,
    terrain: ionToken ? C.Terrain.fromWorldTerrain()
      : new C.Terrain(C.ArcGISTiledElevationTerrainProvider.fromUrl(ESRI_ELEVATION)),
    baseLayerPicker: false, geocoder: false, homeButton: false, sceneModePicker: false,
    navigationHelpButton: false, infoBox: false, selectionIndicator: true, fullscreenButton: true,
    animation: true, timeline: true, shouldAnimate: false,
  });
  const scene = viewer.scene;
  scene.globe.enableLighting = false;
  scene.fog.enabled = true;
  scene.skyAtmosphere.show = true;
  scene.postProcessStages.fxaa.enabled = true;
  // Hills hide what is behind them (Cesium draws everything on top of terrain by default).
  scene.globe.depthTestAgainstTerrain = HAS_TERRAIN;
  viewer.clock.clockRange = C.ClockRange.CLAMPED;

  // ---------- state ----------
  let rec = null;          // parsed recording
  let refJD = null;        // JulianDate of ReferenceTime
  let objById = new Map(); // id -> {o, entity, kind}
  let focus = null, target = null;
  let camMode = "chase";
  const look = { yaw: 0, pitch: 0, dist: 60 };   // custom camera offsets (mouse drag / wheel)
  let flybyPos = null;
  let modelPx = 40;

  const kindOf = (type = "") => {
    if (/Air\+(FixedWing|Rotorcraft)/.test(type) && !/Ground/.test(type)) return "air";
    if (/Weapon\+(Missile|Rocket|Bomb|Torpedo)/.test(type) || /Missile|Bomb|Rocket/.test(type)) return "weapon";
    if (/Shell|Bullet|Projectile/.test(type)) return "shell";
    if (/Decoy|Flare|Chaff/.test(type)) return "decoy";
    if (/Explosion/.test(type)) return "explosion";
    if (/Parachutist|Human/.test(type)) return "human";
    if (/Navaid|Bullseye/.test(type)) return "navaid";
    if (/Static|Building/.test(type)) return "static";
    if (/Ground|Sea|Watercraft/.test(type)) return "ground";
    return "other";
  };
  const COLORS = {
    red: "#ff4d4d", blue: "#4fa3ff", green: "#5ee26a", orange: "#ffa53d", yellow: "#ffe45c",
    violet: "#c27bff", cyan: "#4ee8f0", grey: "#b0b6bf", gray: "#b0b6bf", white: "#ffffff",
  };
  const colorOf = (o) => C.Color.fromCssColorString(COLORS[(o.props.Color || "").toLowerCase()] || COLORS.grey);
  const labelOf = (o) => o.props.CallSign || o.props.Name || o.props.Type || o.id;
  // ---------- model mapping (models/models.json) ----------
  const DEFAULT_AIR = { uri: "models/Cesium_Air.glb", scale: 1, offset: null, credit: "Cesium_Air sample model by CesiumGS, Apache 2.0" };
  const modelCfg = { models: [], missing: [] };
  function hprOffset(m) {
    const h = +m.heading || 0, p = +m.pitch || 0, r = +m.roll || 0;
    if (!h && !p && !r) return null;
    return C.Quaternion.fromHeadingPitchRoll(new C.HeadingPitchRoll(C.Math.toRadians(h), C.Math.toRadians(p), C.Math.toRadians(r)));
  }
  async function loadModelConfig() {
    try {
      const r = await fetch("models/models.json");
      if (!r.ok) return;
      const cfg = await r.json();
      for (const m of cfg.models || []) {
        if (!m.file || !m.match) continue;
        const uri = "models/" + m.file.split("/").map(encodeURIComponent).join("/");
        const ok = await fetch(uri, { method: "HEAD" }).then((x) => x.ok).catch(() => false);
        if (!ok) { modelCfg.missing.push(m.file); continue; }
        modelCfg.models.push({
          re: new RegExp(m.match, "i"), kinds: m.kinds, uri, file: m.file,
          scale: +m.scale || 1, radius: +m.radius || 0.15, offset: hprOffset(m), credit: m.credit || "",
          gearDown: m.gearDownNodes || [], gearUp: m.gearUpNodes || [],
        });
      }
      if (modelCfg.models.length) console.info("Models loaded:", modelCfg.models.map((m) => m.file).join(", "));
    } catch (e) {
      console.warn("models/models.json could not be read:", e);
      modelCfg.error = e.message;
    }
  }
  let stationCfg = [];
  const modelsReady = Promise.all([
    loadModelConfig(),
    fetch("models/stations.json").then((r) => (r.ok ? r.json() : { aircraft: [] }))
      .then((j) => { stationCfg = (j.aircraft || []).map((a) => ({ ...a, re: new RegExp(a.match, "i") })); })
      .catch((e) => console.warn("models/stations.json could not be read:", e)),
  ]);
  // Landing gear: shown below this indicated airspeed (takeoff, landing, taxi), hidden above.
  const GEAR_DOWN_BELOW_KT = 190;
  const GEAR_SHOW = new C.Cartesian3(1, 1, 1), GEAR_HIDE = new C.Cartesian3(1e-4, 1e-4, 1e-4);
  function gearNodeTransformations(o, mdl) {
    if (!mdl.gearDown?.length && !mdl.gearUp?.length) return undefined;
    const isDown = (time) => {
      const ias = AcmiParser.sampleAt(o.telemetry.IAS, tOf(time));
      return ias !== undefined && ias < GEAR_DOWN_BELOW_KT;
    };
    const down = new C.CallbackProperty((time) => (isDown(time) ? GEAR_SHOW : GEAR_HIDE), false);
    const up = new C.CallbackProperty((time) => (isDown(time) ? GEAR_HIDE : GEAR_SHOW), false);
    const nt = {};
    for (const n of mdl.gearDown) nt[n] = new C.NodeTransformationProperty({ scale: down });
    for (const n of mdl.gearUp) nt[n] = new C.NodeTransformationProperty({ scale: up });
    return nt;
  }

  // Minimum pixel size enlarges distant models, up to this many times their true size. Cesium's
  // maximumScale caps the total scale, so it is set to model scale x factor to treat all models alike.
  const MAX_ENLARGE_AIR = 400;
  const MAX_ENLARGE_GROUND = 10;
  // Ground vehicle models are drawn up to this distance from the camera; beyond it they become dots.
  // (At 6 km a 10x enlarged truck is still about the 10 px minimum.)
  const GROUND_MODEL_RANGE_M = 6000;
  const GROUND_MODEL_PX = 10;

  function modelFor(o, kind) {
    const text = `${o.props.Name || ""} ${o.props.Type || ""}`;
    for (const m of modelCfg.models) if ((!m.kinds || m.kinds.includes(kind)) && m.re.test(text)) return m;
    return kind === "air" ? DEFAULT_AIR : null;
  }

  const jd = (t) => C.JulianDate.addSeconds(refJD, t, new C.JulianDate());
  const tOf = (time) => C.JulianDate.secondsDifference(time, refJD);

  // ---------- loading ----------
  async function listRecordings() {
    const ul = $("file-list");
    try {
      const r = await fetch("api/acmi");
      if (!r.ok) throw new Error(r.status);
      const data = await r.json();
      $("acmi-dir").textContent = data.dir;
      ul.innerHTML = "";
      if (!data.files.length) ul.innerHTML = '<li class="muted">No recordings found in this folder.</li>';
      for (const f of data.files) {
        const li = document.createElement("li");
        const when = new Date(f.mtime * 1000).toLocaleString();
        li.innerHTML = `<span></span><span class="meta">${(f.size / 1048576).toFixed(1)} MB · ${when}</span>`;
        li.firstChild.textContent = f.name;
        li.onclick = () => loadFromServer(f.name);
        ul.appendChild(li);
      }
    } catch {
      ul.innerHTML = '<li class="muted">Could not reach the local server. Start it with start.bat, or drop a file below.</li>';
    }
  }

  async function loadFromServer(name) {
    status(`Downloading ${name}…`);
    const r = await fetch("api/acmi/" + encodeURIComponent(name));
    if (!r.ok) return status(`Could not load ${name} (${r.status}).`);
    await loadBuffer(await r.arrayBuffer(), name);
  }

  async function loadBuffer(buf, name) {
    try {
      const bytes = new Uint8Array(buf);
      let text;
      if (bytes[0] === 0x50 && bytes[1] === 0x4b) { // "PK" = zip
        status("Unzipping…");
        const zip = await JSZip.loadAsync(buf);
        const entry = Object.values(zip.files).find((f) => !f.dir);
        if (!entry) throw new Error("empty zip");
        text = await entry.async("string");
      } else {
        text = new TextDecoder("utf-8").decode(bytes);
      }
      status("Parsing…");
      await new Promise((r) => setTimeout(r, 20));
      const parsed = AcmiParser.parse(text);
      if (!parsed.objects.length) throw new Error("no objects in recording");
      status("Building scene…");
      await modelsReady;
      await new Promise((r) => setTimeout(r, 20));
      buildScene(parsed, name);
      $("loader").classList.add("hidden");
      status("");
    } catch (e) {
      console.error(e);
      status(`Failed to open ${name}: ${e.message}. A recording still being written (or cut off by a crash) may be incomplete.`);
    }
  }
  const status = (s) => { $("load-status").textContent = s; };

  // ---------- scene ----------
  function orientationAt(pos, o, i) {
    // Tacview: yaw = compass heading (deg, clockwise from north), pitch up +, roll right +.
    // Cesium HPR on a model whose nose is +X: heading 0 = east, so subtract 90 degrees.
    const hpr = new C.HeadingPitchRoll(
      C.Math.toRadians(o.yaw[i] - 90), C.Math.toRadians(o.pitch[i]), C.Math.toRadians(o.roll[i])
    );
    return C.Transforms.headingPitchRollQuaternion(pos, hpr);
  }

  function buildScene(parsed, name) {
    viewer.entities.removeAll();
    objById = new Map();
    focus = target = null;
    rec = parsed;
    const ref = parsed.header.ReferenceTime || "2000-01-01T00:00:00Z";
    refJD = C.JulianDate.fromIso8601(ref);
    const start = jd(parsed.minT), stop = jd(parsed.maxT);

    viewer.entities.suspendEvents();
    for (const o of parsed.objects) {
      const kind = kindOf(o.props.Type);
      const color = colorOf(o);
      const n = o.t.length;
      const times = o.t.map(jd);
      const positions = o.t.map((_, i) => C.Cartesian3.fromDegrees(o.lon[i], o.lat[i], o.alt[i] + GEOID_OFFSET_M));
      // Ground units are moved onto the terrain by snapGroundToTerrain() (no per-frame clamping: with
      // time-dynamic positions Cesium re-clamps every frame, which froze playback with ~700 units).
      const onTerrain = HAS_TERRAIN && (kind === "ground" || kind === "static");
      const stationary = n > 1 && o.lon.every((v, i) => v === o.lon[0] && o.lat[i] === o.lat[0] && o.alt[i] === o.alt[0]);

      let position;
      if (n === 1 || stationary) position = new C.ConstantPositionProperty(positions[0]);
      else {
        position = new C.SampledPositionProperty();
        position.addSamples(times, positions);
        if (kind === "air" || kind === "weapon") {
          position.setInterpolationOptions({ interpolationDegree: 2, interpolationAlgorithm: C.HermitePolynomialApproximation });
        }
        position.forwardExtrapolationType = C.ExtrapolationType.HOLD;
        position.backwardExtrapolationType = C.ExtrapolationType.HOLD;
      }

      let orientation;
      if (o.hasOrientation && !isNaN(o.yaw[0])) {
        const fixedAttitude = n === 1 || (stationary && o.yaw.every((v, i) => v === o.yaw[0] && o.pitch[i] === o.pitch[0] && o.roll[i] === o.roll[0]));
        if (fixedAttitude) orientation = new C.ConstantProperty(orientationAt(positions[0], o, 0));
        else {
          orientation = new C.SampledProperty(C.Quaternion);
          orientation.addSamples(times, positions.map((p, i) => orientationAt(p, o, i)));
          orientation.forwardExtrapolationType = C.ExtrapolationType.HOLD;
          orientation.backwardExtrapolationType = C.ExtrapolationType.HOLD;
        }
      } else if (n > 1 && kind === "weapon") {
        orientation = new C.VelocityOrientationProperty(position);
      }

      // The cameras use the true body attitude; the drawn model may need an extra rotation.
      const mdl = modelFor(o, kind);
      const bodyOrientation = orientation;
      if (mdl && mdl.offset && bodyOrientation) {
        const off = mdl.offset;
        orientation = new C.CallbackProperty((time, result) => {
          const q = bodyOrientation.getValue(time);
          return q ? C.Quaternion.multiply(q, off, result || new C.Quaternion()) : undefined;
        }, false);
      }

      const isStatic = kind === "static" || kind === "navaid";
      const stopT = o.removedT != null ? jd(o.removedT) : stop;
      const startT = isStatic ? start : times[0];
      const ent = {
        id: o.id, name: labelOf(o), position, orientation,
        availability: new C.TimeIntervalCollection([new C.TimeInterval({ start: startT, stop: stopT })]),
      };

      if (kind === "air") {
        ent.model = {
          uri: mdl.uri, scale: mdl.scale, minimumPixelSize: modelPx, maximumScale: mdl.scale * MAX_ENLARGE_AIR,
          silhouetteColor: color, silhouetteSize: $("opt-outlines").checked ? 1.5 : 0,
          nodeTransformations: gearNodeTransformations(o, mdl),
        };
        ent.label = labelGraphics(labelOf(o), color, 300000);
        ent.path = { leadTime: 0, trailTime: 60, width: 2, resolution: 0.25, material: color.withAlpha(0.85) };
      } else if (kind === "weapon") {
        if (mdl) ent.model = { uri: mdl.uri, scale: mdl.scale, minimumPixelSize: Math.round(modelPx / 3), maximumScale: mdl.scale * MAX_ENLARGE_AIR };
        else ent.point = { pixelSize: 6, color: C.Color.WHITE, outlineColor: color, outlineWidth: 2 };
        ent.path = { leadTime: 0, trailTime: 15, width: 3, resolution: 0.1, material: C.Color.WHITE.withAlpha(0.7) };
        ent.label = labelGraphics(o.props.Name || "weapon", C.Color.WHITE, 30000);
      } else if (kind === "shell") {
        ent.point = { pixelSize: 3, color: C.Color.fromCssColorString("#ffe45c") };
      } else if (kind === "decoy") {
        const flare = /Flare/.test(o.props.Type);
        ent.point = { pixelSize: flare ? 6 : 3, color: flare ? C.Color.ORANGE : C.Color.LIGHTGRAY };
      } else if (kind === "explosion") {
        ent.point = { pixelSize: 18, color: C.Color.ORANGE.withAlpha(0.85), outlineColor: C.Color.YELLOW, outlineWidth: 2 };
      } else if (kind === "human") {
        ent.point = { pixelSize: 6, color: C.Color.WHITE };
        ent.label = labelGraphics("Parachute", C.Color.WHITE, 20000);
      } else if (kind === "navaid") {
        ent.point = { pixelSize: 8, color: C.Color.CYAN };
        ent.label = labelGraphics(o.props.Name || "Bullseye", C.Color.CYAN, 2000000);
      } else if (kind === "ground" || kind === "static") {
        // With a model: model up close, coloured dot further out.
        if (mdl) {
          ent.model = {
            uri: mdl.uri, scale: mdl.scale, minimumPixelSize: GROUND_MODEL_PX, maximumScale: mdl.scale * MAX_ENLARGE_GROUND,
            silhouetteColor: color, silhouetteSize: $("opt-outlines").checked ? 1 : 0,
            distanceDisplayCondition: new C.DistanceDisplayCondition(0, GROUND_MODEL_RANGE_M),
          };
        }
        ent.point = {
          pixelSize: kind === "ground" ? 7 : 4, color: kind === "ground" ? color : color.withAlpha(0.6),
          outlineColor: C.Color.BLACK, outlineWidth: 1,
          distanceDisplayCondition: new C.DistanceDisplayCondition(mdl ? GROUND_MODEL_RANGE_M : 0, kind === "ground" ? 60000 : 25000),
        };
        ent.label = labelGraphics(o.props.Name || kind, color, 8000);
        ent.label.show = false;
        if (onTerrain) {
          // Hidden behind hills like the vehicle; pulled 15 m toward the camera so the ground under it doesn't cover it.
          ent.label.disableDepthTestDistance = 0;
          ent.label.eyeOffset = new C.Cartesian3(0, 0, -15);
        }
      } else {
        ent.point = { pixelSize: 4, color };
      }
      const entity = viewer.entities.add(ent);
      objById.set(o.id, { o, entity, kind, bodyOrientation, model: mdl });
    }
    viewer.entities.resumeEvents();
    showCredits();
    snapGroundToTerrain(parsed);

    const clock = viewer.clock;
    clock.startTime = start.clone(); clock.stopTime = stop.clone(); clock.currentTime = start.clone();
    clock.multiplier = 1; clock.shouldAnimate = false;
    viewer.timeline.zoomTo(start, stop);

    $("file-title").textContent = name;
    $("file-title").title = name;
    showLoadout(name, parsed);
    fillPickers();
    fillEvents();
    applyDisplayOptions();
    const pilot = parsed.objects.find((o) => o.props.Pilot && kindOf(o.props.Type) === "air");
    const firstAir = parsed.objects.find((o) => kindOf(o.props.Type) === "air");
    setFocus((pilot || firstAir || parsed.objects[0]).id);
    setCam(firstAir ? "chase" : "free");
  }

  // Ground units are drawn clamped to the terrain, but their recorded altitude comes from BMS's own terrain,
  // which differs from the real one. Move their positions onto the real surface so the cameras aim at them
  // (not at a point inside a hill or in the air). Runs once per recording, in the background.
  async function snapGroundToTerrain(parsed) {
    if (!HAS_TERRAIN) return;
    try {
      if (viewer.terrainProvider instanceof C.EllipsoidTerrainProvider) {
        await new Promise((resolve) => {
          const off = scene.terrainProviderChanged.addEventListener(() => { off(); resolve(); });
        });
      }
      const items = [], carts = [];
      for (const x of objById.values()) {
        if (x.kind !== "ground" && x.kind !== "static") continue;
        const o = x.o, idx = [], seen = new Map();
        for (let i = 0; i < o.t.length; i++) {
          const key = o.lon[i].toFixed(6) + "," + o.lat[i].toFixed(6);
          if (!seen.has(key)) { seen.set(key, carts.length); carts.push(C.Cartographic.fromDegrees(o.lon[i], o.lat[i])); }
          idx.push(seen.get(key));
        }
        items.push({ x, idx });
      }
      if (!carts.length) return;
      await C.sampleTerrainMostDetailed(viewer.terrainProvider, carts);
      if (rec !== parsed) return; // another recording was opened meanwhile
      for (const { x, idx } of items) {
        const o = x.o;
        const pos = idx.map((k) => C.Cartesian3.fromRadians(carts[k].longitude, carts[k].latitude, carts[k].height || 0));
        if (o.t.length === 1 || idx.every((k) => k === idx[0])) x.entity.position = new C.ConstantPositionProperty(pos[0]);
        else {
          const sp = new C.SampledPositionProperty();
          sp.addSamples(o.t.map(jd), pos);
          sp.forwardExtrapolationType = sp.backwardExtrapolationType = C.ExtrapolationType.HOLD;
          x.entity.position = sp;
        }
      }
      flybyPos = null; // re-place a fly-by camera that was set up before the units moved
      console.info(`Ground units placed on terrain (${carts.length} points).`);
    } catch (e) {
      console.warn("Could not sample terrain heights for ground units:", e);
    }
  }

  // ---------- loadout (BMS debrief record matched to this recording by end time) ----------
  let loadoutToken = 0;
  async function showLoadout(name, parsed) {
    const box = $("loadout");
    const token = ++loadoutToken;
    box.className = "";
    box.innerHTML = '<p class="muted">Looking for the debrief record…</p>';
    let data;
    try {
      const r = await fetch("api/loadout/" + encodeURIComponent(name));
      if (r.status === 404 && r.headers.get("Content-Type")?.includes("html")) throw new Error("old server");
      data = r.ok ? await r.json() : { record: null, reason: r.status === 404
        ? "Only available for recordings opened from the BMS Acmi folder list." : `Server error ${r.status}.` };
    } catch {
      data = { record: null, reason: "Restart start.bat to enable loadouts (the running server is older)." };
    }
    if (token !== loadoutToken) return; // another recording was opened meanwhile
    const rec = data.record;
    if (!rec) {
      box.innerHTML = '<p class="muted"></p>';
      box.firstChild.textContent = "No loadout: " + (data.reason || "no debrief record found.");
      return;
    }
    const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
    let html = `<p>${esc(rec.aircraft || "?")} · ${esc(rec.flight || "?")} · ${esc(rec.missionType || "")}<br>
      <span class="muted">${esc(rec.game || "")}${rec.mission ? " · " + esc(rec.mission) : ""}</span></p>`;
    if (/instant action/i.test(rec.game || "")) html += '<p class="muted">Instant Action always uses this fixed default loadout.</p>';
    for (const pl of rec.pilots) {
      const ac = parsed.objects.find((o) => o.props.Pilot && o.props.Pilot === pl.Callsign && kindOf(o.props.Type) === "air");
      html += `<div class="lo-head"><span>${esc(pl.Callsign || "Pilot " + pl.slot)}
        <span class="muted">${esc(pl["Pilot status"] || "")}${pl["Aircraft status"] ? " / aircraft " + esc(pl["Aircraft status"]) : ""}</span></span>
        ${ac ? `<button data-focus="${esc(ac.id)}" title="Focus this aircraft">Focus</button>` : ""}</div>`;
      html += "<table><tr><th>Store</th><th>Carried</th><th>Fired</th><th>Hit</th></tr>";
      let gunNote = false;
      for (const w of pl.weapons) {
        // BMS mislabels the gun in some debriefs (an F-16's 510-round M61 shows up as "30mm AAA (RG)").
        const odd = /AAA/.test(w.name) && /F-16/.test(rec.aircraft || "");
        if (odd) gunNote = true;
        html += `<tr class="${w.fired ? "used" : ""}"><td>${esc(w.name)}${odd ? " *" : ""}</td><td>${w.start}</td><td>${w.fired || "–"}</td><td>${w.hit || "–"}</td></tr>`;
      }
      html += "</table>";
      if (gunNote) html += '<p class="muted">* Gun, as named by BMS; on the F-16 this is the 20 mm M61.</p>';
      const kills = ["AA", "AG", "AS", "AN"].map((k) => [k, +pl[k + " Kills"] || 0]).filter(([, n]) => n);
      if (kills.length) html += `<p class="muted">Kills: ${kills.map(([k, n]) => `${n} ${k}`).join(", ")}</p>`;
    }
    box.innerHTML = html;
    box.querySelectorAll("button[data-focus]").forEach((b) => { b.onclick = () => setFocus(b.dataset.focus); });
    const drawn = [];
    for (const pl of rec.pilots) {
      const ac = parsed.objects.find((o) => o.props.Pilot && o.props.Pilot === pl.Callsign && kindOf(o.props.Type) === "air");
      if (ac) drawn.push(hangStores(ac, pl.weapons, parsed));
    }
    const note = drawn.find((d) => d && d.note);
    if (note) box.insertAdjacentHTML("beforeend", `<p class="muted">${esc(note.note)}</p>`);
  }

  // ---------- stores drawn on the aircraft ----------
  const GUN_RE = /\bmm\b|M61|GAU|\bgun\b|cannon/i;
  const AA_RE = /AIM-|AA-\d|\bR-\d|Python|Magic|MICA|IRIS|Meteor|ASRAAM|Derby/i;
  const MULTI_RE = /AGM-?65|Maverick|Mk-?82|GBU-?12|CBU|Mk-?20|BLU-|LAU-|Rocket|Hydra|CRV/i; // up to 3 per station
  function storeModel(name) {
    for (const m of modelCfg.models) {
      if ((m.kinds || []).some((k) => k === "weapon" || k === "store") && m.re.test(name)) return m;
    }
    return null;
  }
  // Store positions on one station, relative to the station point (left, up), for 1-3 stores.
  const CLUSTER = { 1: [[0, 0]], 2: [[0.21, 0], [-0.21, 0]], 3: [[0.21, 0], [-0.21, 0], [0, -0.3]] };

  function planStores(acCfg, weapons) {
    const items = weapons.filter((w) => w.start > 0 && !GUN_RE.test(w.name) && w.start < 50)
      .map((w) => ({ ...w, mdl: storeModel(w.name) }));
    const isPod = (w) => /AN\/|pod/i.test(w.name) && !/tank/i.test(w.name);
    const pylon = items.filter((w) => !isPod(w)), pods = items.filter(isPod);
    const plan = []; // {station, name, mdl, slot, of}
    const used = new Set();
    const put = (st, w, n) => { used.add(st); for (let i = 0; i < n; i++) plan.push({ station: st, name: w.name, mdl: w.mdl, slot: i, of: n }); };
    // Pods: targeting pods on the right intake, navigation / HTS pods on the left, ECM pods on the centreline.
    for (const w of pods) {
      const pref = /AAQ-?(14|28|33)|LANTIRN|SNIPER|LITENING|targ/i.test(w.name) ? ["5R", "5L"]
        : /ALQ|ECM/i.test(w.name) ? ["5", "3", "7"] : ["5L", "5R"];
      const st = pref.find((s) => acCfg.stations[s] && !used.has(s));
      if (st) put(st, w, 1);
    }
    if (pylon.length === acCfg.order.length && pylon.every((w) => w.start === 1)) {
      // One store per station (Instant Action): BMS lists them in station order.
      pylon.forEach((w, i) => { if (!used.has(acCfg.order[i])) put(acCfg.order[i], w, 1); });
      return plan;
    }
    const pairs = [["1", "9"], ["2", "8"], ["3", "7"], ["4", "6"]];
    const takePairs = (prefs, need) => {
      const got = [];
      for (const pr of prefs) if (got.length < need && pr.every((s) => acCfg.stations[s] && !used.has(s))) got.push(pr);
      return got;
    };
    const order = [
      ...pylon.filter((w) => /tank|gal/i.test(w.name)),
      ...pylon.filter((w) => AA_RE.test(w.name)),
      ...pylon.filter((w) => !/tank|gal/i.test(w.name) && !AA_RE.test(w.name)),
    ];
    for (const w of order) {
      let n = w.start;
      if (/tank|gal/i.test(w.name)) {
        if (n % 2 && acCfg.stations["5"] && !used.has("5")) { put("5", w, 1); n--; }
        for (const pr of takePairs([["4", "6"], ["3", "7"]], Math.ceil(n / 2))) { put(pr[0], w, 1); put(pr[1], w, 1); n -= 2; }
        continue;
      }
      const prefs = AA_RE.test(w.name) ? [pairs[0], pairs[1], pairs[2]] : [pairs[2], pairs[3], pairs[1], pairs[0]];
      const per = MULTI_RE.test(w.name) ? 3 : 1;
      if (n === 1) {
        const st = ["5", ...prefs.flat()].find((s) => acCfg.stations[s] && !used.has(s));
        if (st) put(st, w, 1);
        continue;
      }
      const got = takePairs(prefs, Math.ceil(n / (2 * per)));
      const stations = got.flat();
      stations.forEach((st, i) => {
        const k = Math.min(per, Math.ceil(n / (stations.length - i)));
        if (k > 0) { put(st, w, k); n -= k; }
      });
      if (n === 1 && acCfg.stations["5"] && !used.has("5")) put("5", w, 1);
    }
    return plan;
  }

  function hangStores(o, weapons, parsed) {
    const x = objById.get(o.id);
    const acMdl = modelFor(o, "air");
    const acCfg = stationCfg.find((a) => a.re.test(o.props.Name || "") && (!a.model || a.model === acMdl.file));
    if (!x || !x.bodyOrientation) return null;
    if (!acCfg) return { note: "Stores are only drawn on aircraft with a station table (models/stations.json): currently the F-16." };
    const plan = planStores(acCfg, weapons);

    // Hide a store when a weapon of the same kind leaves this aircraft in the recording.
    const releases = [];
    for (const w of parsed.objects) {
      if (kindOf(w.props.Type) !== "weapon" || !w.t.length) continue;
      const t0 = jd(w.t[0]);
      const ap = x.entity.position.getValue(t0);
      if (!ap) continue;
      const wp = C.Cartesian3.fromDegrees(w.lon[0], w.lat[0], w.alt[0] + GEOID_OFFSET_M);
      if (C.Cartesian3.distance(ap, wp) < 150) releases.push({ t: w.t[0], name: w.props.Name || "", mdl: modelFor(w, "weapon") });
    }
    releases.sort((a, b) => a.t - b.t);
    const releaseAt = new Map();
    for (const r of releases) {
      const s = plan.find((p) => !releaseAt.has(p) && ((r.mdl && p.mdl === r.mdl) || p.name.split(" ")[0] === r.name.split(" ")[0]));
      if (s) releaseAt.set(s, r.t);
    }

    const R = acCfg.radius || 8;
    const acEnt = x.entity;
    let cacheTime = null, cacheFrame = -1, cache = null;
    const frame = (time) => { // aircraft position, axes and Cesium's minimum-pixel-size enlargement, once per frame
      const fn = scene.frameState.frameNumber; // the camera moves even while the replay is paused
      if (cacheFrame === fn && cacheTime && C.JulianDate.equals(cacheTime, time)) return cache;
      cacheFrame = fn;
      const pos = acEnt.position.getValue(time), q = x.bodyOrientation.getValue(time);
      if (!pos || !q) return (cache = null);
      const m = C.Matrix3.fromQuaternion(q);
      const mpp = scene.camera.getPixelSize(new C.BoundingSphere(pos, R), scene.drawingBufferWidth, scene.drawingBufferHeight);
      const px = modelPx * (scene.pixelRatio || 1);
      const k = 2 * R / mpp < px ? Math.min(px * mpp / (2 * R), MAX_ENLARGE_AIR) : 1;
      cacheTime = C.JulianDate.clone(time, cacheTime);
      return (cache = { pos, q, m, k });
    };
    const avail = acEnt.availability && acEnt.availability.get(0);
    let count = 0;
    for (const s of plan) {
      if (!s.mdl) continue;
      const st = acCfg.stations[s.station];
      const r = s.mdl.radius;
      const [dl, du] = (CLUSTER[s.of] || CLUSTER[1])[s.slot] || [0, 0];
      const extra = s.of > 1 ? 0.1 : 0;
      const off = new C.Cartesian3(st.fwd, st.left + dl, st.center ? st.up : st.up - (st.gap || 0) - extra - r + du);
      const stop = releaseAt.has(s) ? jd(releaseAt.get(s)) : avail ? avail.stop : undefined;
      const start = avail ? avail.start : undefined;
      const storeOff = s.mdl.offset;
      viewer.entities.add({
        name: `${s.name} (station ${s.station})`,
        availability: start && stop ? new C.TimeIntervalCollection([new C.TimeInterval({ start, stop })]) : undefined,
        position: new C.CallbackProperty((time, result) => {
          const f = frame(time);
          if (!f) return undefined;
          const v = C.Matrix3.multiplyByVector(f.m, off, new C.Cartesian3());
          return C.Cartesian3.add(f.pos, C.Cartesian3.multiplyByScalar(v, f.k, v), result || new C.Cartesian3());
        }, false),
        orientation: new C.CallbackProperty((time, result) => {
          const f = frame(time);
          if (!f) return undefined;
          return storeOff ? C.Quaternion.multiply(f.q, storeOff, result || new C.Quaternion()) : C.Quaternion.clone(f.q, result);
        }, false),
        model: {
          uri: s.mdl.uri,
          scale: new C.CallbackProperty((time) => { const f = frame(time); return s.mdl.scale * (f ? f.k : 1); }, false),
          show: new C.CallbackProperty((time) => { const sh = acEnt.model && acEnt.model.show; return sh && sh.getValue ? sh.getValue(time) !== false : true; }, false),
        },
      });
      count++;
    }
    console.info(`Stores hung on ${labelOf(o)}: ${count} of ${plan.length} (${plan.map((p) => p.station + "=" + p.name).join(", ")})`);
    return null;
  }

  function showCredits() {
    const used = new Map();
    for (const x of objById.values()) if (x.model) used.set(x.model.credit || `${x.model.file || x.model.uri} (add a credit in models.json)`, true);
    const el = $("credits");
    el.innerHTML = "";
    for (const c of used.keys()) { const li = document.createElement("li"); li.textContent = c; el.appendChild(li); }
  }

  function labelGraphics(text, color, maxDist) {
    return {
      text, font: "13px system-ui, sans-serif", fillColor: color, outlineColor: C.Color.BLACK, outlineWidth: 3,
      style: C.LabelStyle.FILL_AND_OUTLINE, pixelOffset: new C.Cartesian2(0, -26),
      distanceDisplayCondition: new C.DistanceDisplayCondition(0, maxDist),
      disableDepthTestDistance: Number.POSITIVE_INFINITY, show: true,
    };
  }

  // ---------- pickers & events ----------
  function fillPickers() {
    const groups = { air: "Aircraft", weapon: "Weapons", human: "Ejections", ground: "Ground vehicles" };
    for (const selId of ["sel-focus", "sel-target"]) {
      const sel = $(selId);
      sel.querySelectorAll("optgroup").forEach((g) => g.remove());
      if (selId === "sel-focus") sel.innerHTML = "";
      for (const [kind, label] of Object.entries(groups)) {
        const items = [...objById.values()].filter((x) => x.kind === kind);
        if (!items.length) continue;
        const g = document.createElement("optgroup");
        g.label = `${label} (${items.length})`;
        items.sort((a, b) => labelOf(a.o).localeCompare(labelOf(b.o)));
        for (const x of items) {
          const opt = document.createElement("option");
          opt.value = x.o.id;
          const nm = x.o.props.Name && x.o.props.CallSign ? `${x.o.props.CallSign} — ${x.o.props.Name}` : labelOf(x.o);
          opt.textContent = x.o.props.Pilot ? `${nm} (${x.o.props.Pilot})` : nm;
          g.appendChild(opt);
        }
        sel.appendChild(g);
      }
    }
  }

  function fillEvents() {
    const evs = [];
    for (const e of rec.events) {
      if (e.type === "LeftArea") continue;
      const who = e.ids.map((id) => objById.get(id)).filter(Boolean).map((x) => labelOf(x.o)).join(" → ");
      evs.push({ t: e.t, text: `${e.type}${who ? ": " + who : ""}${e.text ? " — " + e.text : ""}`, id: e.ids[0] });
    }
    // Synthesized events: weapon launches, ejections, aircraft destroyed / gone.
    for (const { o, kind } of objById.values()) {
      if (kind === "weapon") evs.push({ t: o.t[0], text: `Launch: ${o.props.Name || "weapon"}`, id: o.id });
      if (kind === "human") evs.push({ t: o.t[0], text: "Ejection", id: o.id });
      if (kind === "air") {
        const h = o.telemetry.Health;
        if (h) { const i = h.v.findIndex((v) => v <= 0); if (i >= 0) evs.push({ t: h.t[i], text: `Destroyed: ${labelOf(o)}`, id: o.id }); }
        if (o.removedT != null && o.removedT < rec.maxT - 0.5) evs.push({ t: o.removedT, text: `Gone: ${labelOf(o)}`, id: o.id });
        const lk = o.telemetry.LockedTarget;
        if (lk) {
          let prev = null;
          lk.v.forEach((v, i) => {
            if (v && v !== "0" && v !== prev) {
              const tgt = objById.get(v);
              evs.push({ t: lk.t[i], text: `Lock: ${labelOf(o)} → ${tgt ? labelOf(tgt.o) : v}`, id: o.id });
            }
            prev = v;
          });
        }
      }
    }
    evs.sort((a, b) => a.t - b.t);
    const ul = $("events");
    ul.innerHTML = "";
    $("ev-count").textContent = `(${evs.length})`;
    if (!evs.length) ul.innerHTML = '<li class="muted">No events in this recording.</li>';
    for (const e of evs.slice(0, 2000)) {
      const li = document.createElement("li");
      li.innerHTML = `<span class="t">${fmtT(e.t - rec.minT)}</span><span></span>`;
      li.lastChild.textContent = e.text;
      li.onclick = () => {
        viewer.clock.currentTime = jd(Math.max(rec.minT, e.t - 3));
        if (e.id && objById.has(e.id)) setFocus(e.id);
      };
      ul.appendChild(li);
    }
  }
  const fmtT = (s) => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

  function setFocus(id) {
    const x = objById.get(id);
    if (!x) return;
    if (focus && focus.entity.model) focus.entity.model.show = true;
    focus = x;
    $("sel-focus").value = id;
    viewer.selectedEntity = undefined;
    flybyPos = null;
    if (camMode === "orbit") viewer.trackedEntity = focus.entity;
    if (camMode === "cockpit" && focus.entity.model) focus.entity.model.show = false;
  }

  function cycleFocus(dir) {
    const airs = [...objById.values()].filter((x) => x.kind === "air" && x.entity.isAvailable(viewer.clock.currentTime));
    if (!airs.length) return;
    const i = airs.indexOf(focus);
    setFocus(airs[(i + dir + airs.length) % airs.length].o.id);
  }

  // ---------- cameras ----------
  const HINTS = {
    chase: "Behind the focus object. Drag to swing around, wheel to zoom.",
    orbit: "Cesium orbit around the focus object. Drag / right-drag / wheel.",
    cockpit: "From the focus object's nose. Drag to look around.",
    target: "Behind the focus object, looking at the target. Wheel to zoom.",
    flyby: "Fixed camera placed ahead; the aircraft flies past.",
    top: "Straight down on the focus object. Wheel to zoom.",
    free: "Free camera. Drag to pan, right-drag/wheel to zoom, middle-drag to tilt.",
  };
  function setCam(mode) {
    camMode = mode;
    document.querySelectorAll("#cams button").forEach((b) => b.classList.toggle("active", b.dataset.cam === mode));
    $("cam-hint").textContent = HINTS[mode];
    look.yaw = 0; look.pitch = 0; flybyPos = null;
    look.dist = { chase: 60, target: 80, top: 1500 }[mode] || look.dist;
    viewer.trackedEntity = undefined;
    scene.camera.lookAtTransform(C.Matrix4.IDENTITY);
    const ctrl = scene.screenSpaceCameraController;
    const builtin = mode === "orbit" || mode === "free";
    ctrl.enableInputs = builtin;
    if (focus && focus.entity.model) focus.entity.model.show = mode !== "cockpit";
    if (mode === "orbit" && focus) viewer.trackedEntity = focus.entity;
    if (mode === "free" && focus) {
      const p = focus.entity.position.getValue(viewer.clock.currentTime);
      if (p) scene.camera.lookAt(p, new C.HeadingPitchRange(0, -0.4, 2000));
      scene.camera.lookAtTransform(C.Matrix4.IDENTITY);
    }
  }

  const tmp = { m: new C.Matrix3(), fwd: new C.Cartesian3(), left: new C.Cartesian3(), up: new C.Cartesian3() };
  function bodyAxes(x, time, pos) {
    const entity = x.entity;
    let q = x.bodyOrientation && x.bodyOrientation.getValue(time);
    if (!q) { // no attitude data: derive heading from motion
      const p2 = entity.position.getValue(C.JulianDate.addSeconds(time, 0.5, new C.JulianDate()));
      const v = p2 ? C.Cartesian3.subtract(p2, pos, new C.Cartesian3()) : null;
      const up = C.Ellipsoid.WGS84.geodeticSurfaceNormal(pos, new C.Cartesian3());
      if (v && C.Cartesian3.magnitude(v) > 0.01) {
        const fwd = C.Cartesian3.normalize(v, v);
        const left = C.Cartesian3.normalize(C.Cartesian3.cross(up, fwd, new C.Cartesian3()), new C.Cartesian3());
        return { fwd, left, up: C.Cartesian3.cross(fwd, left, new C.Cartesian3()) };
      }
      const enu = C.Transforms.eastNorthUpToFixedFrame(pos);
      const col = (i) => C.Cartesian3.fromCartesian4(C.Matrix4.getColumn(enu, i, new C.Cartesian4()));
      return { fwd: col(1), left: C.Cartesian3.negate(col(0), new C.Cartesian3()), up }; // north, west, up
    }
    C.Matrix3.fromQuaternion(q, tmp.m);
    return {
      fwd: C.Matrix3.getColumn(tmp.m, 0, new C.Cartesian3()),
      left: C.Matrix3.getColumn(tmp.m, 1, new C.Cartesian3()),
      up: C.Matrix3.getColumn(tmp.m, 2, new C.Cartesian3()),
    };
  }
  const add = (a, b, s = 1) => C.Cartesian3.add(a, C.Cartesian3.multiplyByScalar(b, s, new C.Cartesian3()), new C.Cartesian3());
  const norm = (v) => C.Cartesian3.normalize(v, new C.Cartesian3());
  const sub = (a, b) => C.Cartesian3.subtract(a, b, new C.Cartesian3());

  const finite = (v) => v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
  const safeNorm = (v, fallback) => (C.Cartesian3.magnitude(v) > 1e-6 ? norm(v) : fallback);
  const camCarto = new C.Cartographic();
  function placeCamera(dest, lookAtOrDir, upHint, isDirection = false) {
    // Never hand Cesium an invalid camera: a NaN position makes it request terrain tiles without end.
    if (!finite(dest) || !finite(lookAtOrDir) || !finite(upHint)) return;
    // Keep the camera at least 2 m above the terrain (fly-by and chase near ground units).
    const carto = C.Cartographic.fromCartesian(dest, undefined, camCarto);
    const ground = carto && scene.globe.getHeight(carto);
    if (ground !== undefined && carto.height < ground + 2) dest = C.Cartesian3.fromRadians(carto.longitude, carto.latitude, ground + 2);
    const dir = isDirection ? norm(lookAtOrDir) : norm(sub(lookAtOrDir, dest));
    const right = norm(C.Cartesian3.cross(dir, upHint, new C.Cartesian3()));
    const up = norm(C.Cartesian3.cross(right, dir, new C.Cartesian3()));
    if (!finite(dir) || !finite(up)) return;
    scene.camera.setView({ destination: dest, orientation: { direction: dir, up } });
  }

  function resolveTarget(time, pos) {
    if (target && target.entity.isAvailable(time)) return target;
    const lk = AcmiParser.sampleAt(focus.o.telemetry.LockedTarget, tOf(time));
    if (lk && objById.has(lk) && objById.get(lk).entity.isAvailable(time)) return objById.get(lk);
    let best = null, bestD = Infinity; // nearest other aircraft
    for (const x of objById.values()) {
      if (x === focus || x.kind !== "air" || !x.entity.isAvailable(time)) continue;
      const p = x.entity.position.getValue(time);
      if (!p) continue;
      const d = C.Cartesian3.distance(p, pos);
      if (d < bestD) { bestD = d; best = x; }
    }
    return best;
  }

  function updateCamera(time) {
    if (!focus || camMode === "orbit" || camMode === "free") return;
    const pos = focus.entity.position.getValue(time);
    if (!pos) return;
    const worldUp = C.Ellipsoid.WGS84.geodeticSurfaceNormal(pos, new C.Cartesian3());
    const ax = bodyAxes(focus, time, pos);

    if (camMode === "chase") {
      // Horizon-stable chase: use the flat heading, not the bank angle.
      const fwdFlat = norm(add(ax.fwd, worldUp, -C.Cartesian3.dot(ax.fwd, worldUp)));
      const leftFlat = norm(C.Cartesian3.cross(worldUp, fwdFlat, new C.Cartesian3()));
      const p = C.Math.toRadians(12) + look.pitch, y = look.yaw, d = look.dist;
      let off = C.Cartesian3.multiplyByScalar(fwdFlat, -d * Math.cos(p) * Math.cos(y), new C.Cartesian3());
      off = add(off, leftFlat, d * Math.cos(p) * Math.sin(y));
      off = add(off, worldUp, d * Math.sin(p));
      placeCamera(add(pos, off), add(pos, fwdFlat, d * 0.15), worldUp);
    } else if (camMode === "cockpit") {
      const eye = add(add(pos, ax.fwd, 4.5), ax.up, 1.0);
      // Look direction: yaw around body up, pitch around body left.
      let dir = add(C.Cartesian3.multiplyByScalar(ax.fwd, Math.cos(look.yaw), new C.Cartesian3()), ax.left, Math.sin(look.yaw));
      dir = add(C.Cartesian3.multiplyByScalar(dir, Math.cos(look.pitch), new C.Cartesian3()), ax.up, Math.sin(look.pitch));
      placeCamera(eye, dir, ax.up, true);
    } else if (camMode === "target") {
      const tgt = resolveTarget(time, pos);
      const tp = tgt && tgt.entity.position.getValue(time);
      if (!tp) { placeCamera(add(add(pos, ax.fwd, -look.dist), worldUp, look.dist * 0.25), pos, worldUp); return; }
      const away = norm(sub(pos, tp));
      const dest = add(add(pos, away, look.dist), worldUp, look.dist * 0.25);
      placeCamera(dest, tp, worldUp);
    } else if (camMode === "flyby") {
      const p2 = focus.entity.position.getValue(C.JulianDate.addSeconds(time, 1, new C.JulianDate()));
      const vel = p2 ? sub(p2, pos) : ax.fwd;
      const speed = Math.max(C.Cartesian3.magnitude(vel), 1);
      const lead = speed > 1 ? Math.max(150, speed * 4) : 40; // 40 m from a parked vehicle
      if (!flybyPos || C.Cartesian3.distance(flybyPos, pos) > lead * 1.6 &&
          C.Cartesian3.dot(vel, sub(pos, flybyPos)) > 0) {
        // Stationary objects (most ground units) have no velocity: use the way they face instead.
        const fwd = speed > 1 ? norm(vel) : safeNorm(ax.fwd, norm(C.Cartesian3.cross(worldUp, C.Cartesian3.UNIT_Z, new C.Cartesian3())));
        const left = norm(C.Cartesian3.cross(worldUp, fwd, new C.Cartesian3()));
        flybyPos = add(add(add(pos, fwd, lead), left, Math.min(60, lead * 0.15)), worldUp, 12);
      }
      placeCamera(flybyPos, pos, worldUp);
    } else if (camMode === "top") {
      const fwdFlat = norm(add(ax.fwd, worldUp, -C.Cartesian3.dot(ax.fwd, worldUp)));
      placeCamera(add(pos, worldUp, look.dist), C.Cartesian3.negate(worldUp, new C.Cartesian3()), fwdFlat, true);
    }
  }

  // Mouse look / zoom for the custom cameras.
  const handler = new C.ScreenSpaceEventHandler(scene.canvas);
  let dragging = null;
  handler.setInputAction((e) => { dragging = { x: e.position.x, y: e.position.y }; }, C.ScreenSpaceEventType.LEFT_DOWN);
  handler.setInputAction(() => { dragging = null; }, C.ScreenSpaceEventType.LEFT_UP);
  handler.setInputAction((e) => {
    if (!dragging || camMode === "orbit" || camMode === "free") return;
    const dx = e.endPosition.x - dragging.x, dy = e.endPosition.y - dragging.y;
    dragging = { x: e.endPosition.x, y: e.endPosition.y };
    const sign = camMode === "cockpit" ? -1 : 1;
    look.yaw += sign * dx * 0.005;
    look.pitch = C.Math.clamp(look.pitch + (camMode === "cockpit" ? -dy : dy) * 0.005, -1.4, 1.4);
  }, C.ScreenSpaceEventType.MOUSE_MOVE);
  handler.setInputAction((delta) => {
    if (camMode === "orbit" || camMode === "free") return;
    look.dist = C.Math.clamp(look.dist * (delta > 0 ? 0.88 : 1.14), 8, 200000);
  }, C.ScreenSpaceEventType.WHEEL);
  handler.setInputAction((e) => { // click an object to focus it
    const picked = scene.pick(e.position);
    if (picked && picked.id && objById.has(picked.id.id)) setFocus(picked.id.id);
  }, C.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
  viewer.cesiumWidget.screenSpaceEventHandler.removeInputAction(C.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);

  // ---------- telemetry ----------
  const fmt = (v, d = 0) => (v === undefined || v === null || isNaN(v) ? "–" : Number(v).toFixed(d));
  let lastHud = 0;
  function updateHud(time) {
    const now = performance.now();
    if (!focus || now - lastHud < 100) return;
    lastHud = now;
    const t = tOf(time), o = focus.o, tm = o.telemetry;
    const i = Math.max(0, upperIndex(o.t, t));
    $("tm-name").textContent = labelOf(o) + (o.props.Name && o.props.CallSign ? ` (${o.props.Name})` : "");
    $("tm-alt").textContent = `${fmt(o.alt[i] * FT)} ft MSL`;
    $("tm-spd").textContent = `${fmt(AcmiParser.sampleAt(tm.IAS, t))} kt / M${fmt(AcmiParser.sampleAt(tm.Mach, t), 2)}`;
    $("tm-hdg").textContent = isNaN(o.yaw[i]) ? "–" : `${fmt(((o.yaw[i] % 360) + 360) % 360)}°`;
    $("tm-g").textContent = `${fmt(AcmiParser.sampleAt(tm.VerticalGForce, t), 1)} g / ${fmt(AcmiParser.sampleAt(tm.AOA, t), 1)}°`;
    $("tm-fuel").textContent = tm.FuelWeight ? `${fmt(AcmiParser.sampleAt(tm.FuelWeight, t))}` : "–";
    const lk = AcmiParser.sampleAt(tm.LockedTarget, t);
    $("tm-lock").textContent = lk && lk !== "0" ? (objById.has(lk) ? labelOf(objById.get(lk).o) : lk) : "–";
  }
  function upperIndex(arr, t) { // last index with arr[i] <= t
    let lo = 0, hi = arr.length - 1;
    if (t < arr[0]) return 0;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (arr[mid] <= t) lo = mid; else hi = mid - 1; }
    return lo;
  }

  scene.preRender.addEventListener((_s, time) => {
    if (!rec) return;
    updateCamera(time);
    updateHud(time);
  });

  // ---------- display options ----------
  function applyDisplayOptions() {
    const labels = $("opt-labels").checked, gl = $("opt-ground-labels").checked;
    const trails = $("opt-trails").checked, statics = $("opt-static").checked, outlines = $("opt-outlines").checked;
    for (const { entity, kind } of objById.values()) {
      if (entity.label) entity.label.show = (kind === "ground" || kind === "static") ? gl : labels;
      if (entity.path) entity.path.show = trails;
      if (kind === "static") entity.show = statics;
      if (entity.model && entity.model.silhouetteColor) entity.model.silhouetteSize = outlines ? (kind === "air" ? 1.5 : 1) : 0;
      // The model-size slider is for aircraft and weapons; ground vehicles keep true size (GROUND_MODEL_PX).
      if (entity.model && kind === "air") entity.model.minimumPixelSize = modelPx;
      else if (entity.model && kind === "weapon") entity.model.minimumPixelSize = Math.round(modelPx / 3);
    }
    $("scale-val").textContent = modelPx ? `(min ${modelPx}px)` : "(true size)";
  }

  // ---------- UI wiring ----------
  document.querySelectorAll("#cams button").forEach((b) => (b.onclick = () => setCam(b.dataset.cam)));
  document.querySelectorAll("[data-speed]").forEach((b) => (b.onclick = () => {
    viewer.clock.multiplier = parseFloat(b.dataset.speed);
    viewer.clock.shouldAnimate = true;
  }));
  $("sel-focus").onchange = (e) => setFocus(e.target.value);
  $("sel-target").onchange = (e) => { target = objById.get(e.target.value) || null; };
  ["opt-labels", "opt-ground-labels", "opt-trails", "opt-static", "opt-outlines"].forEach((id) => ($(id).onchange = applyDisplayOptions));
  $("opt-scale").oninput = (e) => { modelPx = +e.target.value; applyDisplayOptions(); };

  $("btn-open").onclick = () => { $("loader").classList.remove("hidden"); listRecordings(); };
  $("btn-close-loader").onclick = () => { if (rec) $("loader").classList.add("hidden"); };
  $("btn-settings").onclick = () => { $("ion-token").value = ionToken; $("settings").classList.remove("hidden"); };
  $("btn-close-settings").onclick = () => $("settings").classList.add("hidden");
  $("btn-save-token").onclick = () => { store.set("bmsReplay.ionToken", $("ion-token").value.trim() || null); location.reload(); };
  $("btn-clear-token").onclick = () => { store.set("bmsReplay.ionToken", null); location.reload(); };

  const drop = $("drop");
  const openFile = async (f) => { if (f) { status(`Reading ${f.name}…`); await loadBuffer(await f.arrayBuffer(), f.name); } };
  $("file-input").onchange = (e) => openFile(e.target.files[0]);
  ["dragenter", "dragover"].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  document.addEventListener("drop", (e) => {
    $("loader").classList.remove("hidden");
    openFile(e.dataTransfer.files[0]);
  });

  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
    const modes = ["chase", "orbit", "cockpit", "target", "flyby", "top", "free"];
    if (e.key >= "1" && e.key <= "7") setCam(modes[+e.key - 1]);
    else if (e.key === " ") { viewer.clock.shouldAnimate = !viewer.clock.shouldAnimate; e.preventDefault(); }
    else if (e.key === "[") cycleFocus(-1);
    else if (e.key === "]") cycleFocus(1);
    else if (e.key === "o" || e.key === "O") $("btn-open").click();
    else if (e.key === "+" || e.key === "=") viewer.clock.multiplier *= 2;
    else if (e.key === "-") viewer.clock.multiplier /= 2;
    else if (e.key === "ArrowRight") viewer.clock.currentTime = C.JulianDate.addSeconds(viewer.clock.currentTime, 5, new C.JulianDate());
    else if (e.key === "ArrowLeft") viewer.clock.currentTime = C.JulianDate.addSeconds(viewer.clock.currentTime, -5, new C.JulianDate());
  });

  // URL options: ?file=<name in ACMI folder>&cam=<mode>&t=<seconds from start>
  const params = new URLSearchParams(location.search);
  listRecordings();
  if (params.get("file")) {
    loadFromServer(params.get("file")).then(() => {
      if (!rec) return;
      if (params.get("cam")) setCam(params.get("cam"));
      if (params.get("t")) viewer.clock.currentTime = jd(rec.minT + parseFloat(params.get("t")));
    });
  }
})();
