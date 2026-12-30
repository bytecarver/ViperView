# BMS replay

Replays Falcon BMS Tacview recordings (`User\Acmi\*.zip.acmi`) on a 3D globe, with cameras you can
change at any moment during playback.

## Start

Double-click `start.bat`. It starts a small local server on http://127.0.0.1:8765/ (your PC only)
and opens the viewer in your browser. Pick a recording from the list, or drop a `.zip.acmi` /
`.txt.acmi` file on the page.

Options: `start.bat --port 9000`, `start.bat --acmi-dir "E:\other\Acmi"`, `start.bat --no-browser`.
Direct link to a recording: `http://127.0.0.1:8765/?file=<name>&cam=chase&t=30` (t = seconds from start).

Needs Python 3 and an internet connection (CesiumJS, JSZip and the satellite imagery come from the web).

## Cameras

| Key | Camera  | Controls |
|-----|---------|----------|
| 1   | Chase   | Behind the focus object, horizon stays level. Drag to swing around, wheel to zoom. |
| 2   | Orbit   | Cesium orbit around the focus object. Drag, right-drag, wheel. |
| 3   | Cockpit | From the nose, banks with the aircraft. Drag to look around. |
| 4   | Target  | Behind the focus, looking at the target: the selected one, else the radar lock, else the nearest aircraft. |
| 5   | Fly-by  | Fixed camera placed ahead of the aircraft; repositions after it passes. |
| 6   | Top     | Straight down. Wheel to zoom. |
| 7   | Free    | Free Cesium camera. |

Other keys: `Space` play/pause, `[` `]` previous/next aircraft, `+` `-` speed, `←` `→` jump 5 s, `O` open.
Double-click any object to focus it. Click an event in the list to jump there.

## Terrain

3D terrain comes from Esri's public World Elevation service, with Esri satellite imagery; no account needed.
Optionally, paste a Cesium ion access token (free account at ion.cesium.com) under **Terrain settings**
to use Cesium World Terrain and Bing imagery instead.
Hills hide what is behind them. Aircraft name labels stay visible through terrain (like Tacview), and
ground labels do not.
BMS's Korea terrain is not identical to the real one, so aircraft parked on the ground can sit slightly
above or below it. Ground units are clamped to the real terrain, and a few seconds after loading their
positions are moved onto it too, so the cameras aim at them.

## Loadout

The recordings themselves contain no loadout. The Loadout panel reads BMS's debrief log
(`User\Briefings\debrief.txt`), which BMS extends at the end of each flight, and shows the record whose
time stamp matches the moment the recording was last written (within 30 seconds). It lists your own flight
only: stores carried, fired and hit, pilot and aircraft status, and a Focus button for your jet.

- Not every flight gets a record; the panel then says so.
- Instant Action always uses a fixed default loadout (on the F-16 one store per station plus the two
  intake pods). Its debrief names the F-16 gun "30mm AAA (RG)"; the panel marks that line.
- Files dropped onto the page from elsewhere have no loadout.

The same stores are drawn on your jet (F-16 only for now). Station positions are in `models/stations.json`;
Instant Action loadouts are hung one store per station in the order BMS lists them, other loadouts follow
F-16 rules (air-to-air missiles from the wingtips inwards, tanks on 4/6 or the centreline, air-to-ground
stores on 3/7 then 4/6 with up to three Mavericks or bombs per station, targeting pod on the right intake,
navigation / HTS pod on the left, ECM pod on the centreline). A store disappears when a matching weapon
leaves the jet in the recording. Stores without a downloaded model (HARM, GBU-12, CBU-105, tanks, pods)
use simple shapes made by `tools/make_store.py`.

## Your own 3D models

Put `.glb` files in `models\` and map them in `models\models.json` (52 entries so far: 27 aircraft,
13 weapons, 12 ground vehicles, all Sketchfab models listed with their credits). Entries whose file is
missing are skipped. Aircraft without a model use `Cesium_Air.glb`; weapons and ground vehicles without
one are drawn as dots. Ground vehicle models are drawn within 6 km of the camera and become dots
further out (`GROUND_MODEL_RANGE_M` in app.js).

- `match` is a regular expression tested against the object's name and type in the recording
  (e.g. `F-16C-52 ROKAF Air+FixedWing`). Add entries for other aircraft the same way.
- If a model's nose points the wrong way, set `heading` to 90, -90 or 180 (and `pitch`/`roll` if needed).
  If it is too big or small, change `scale`. Cameras always follow the real flight path, whatever the offset.
- Fill in `credit`: it is shown in the viewer, and CC BY models require it.
- Landing gear: `gearDownNodes` / `gearUpNodes` list model parts (glTF node names) that are shown only
  with the gear down / up. The gear is down below 190 kt IAS (`GEAR_DOWN_BELOW_KT` in app.js).
  If a model's gear is fused into other parts, `python tools\split_gear.py in.glb out.glb` moves it
  into separate `GearDown_n` parts and prints their names (used for the KC-10 and KC-135).
  Check with `model-check.html?focus=<n>&gear=up` (n = position in the row, 0 = first).
- To check orientation and size, open http://127.0.0.1:8765/model-check.html: every model should
  point north (along the yellow arrows), next to reference bars (20 m aircraft, 10 m ground, 5 m weapons).
  `?kind=ground` / `?kind=weapon` show the other kinds, `?top=<n>` looks straight down at one model,
  `?focus=<n>` from the side (front on the left).
- Models that come as a zipped glTF (scene.gltf + scene.bin + textures) can be unzipped into a subfolder
  and mapped as e.g. `"file": "f18/scene.gltf"`.
- From Sketchfab, download the **glTF** format.
- `python tools\extract_part.py in.glb out.glb [--node "name"] [--bottom]` moves a model onto its own
  origin (some models are built hundreds of metres away from it and would be drawn off their real position),
  and with `--node` keeps only one part of a file that holds several models (`--list` shows the parts).
  Used for the weapon set, the MiG-21 and all new downloads; `--bottom` puts ground vehicles' wheels on y=0.
- `models\originals\` keeps the files as downloaded, for redoing these steps.

## Brave

Brave Shields' fingerprinting protection adds noise to the aircraft name labels (Cesium draws them
on a canvas). Click the Shields icon in the address bar on the viewer page and turn Shields off for
127.0.0.1; this only affects the local viewer.

## Files

- `acmi-parser.js` – Tacview ACMI 2.x parser (browser + Node).
- `app.js` – scene building, cameras, telemetry, UI.
- `serve.py` – local server; read-only access to the ACMI folder.
- `models/` – 3D models and `models.json`; `Cesium_Air.glb` is the fallback aircraft from the CesiumJS
  sample data (Apache 2.0).
- `tools/split_gear.py`, `tools/extract_part.py` – model preparation; `tools/make_store.py` – generates the simple store models (pure Python, no packages needed).
- `models/stations.json` – where stores hang on each aircraft model.
