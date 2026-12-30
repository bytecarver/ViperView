"""Local web server for the BMS replay viewer.

Serves this folder plus a small read-only API over the BMS ACMI folder:
  GET /api/acmi          -> JSON list of recordings (newest first)
  GET /api/acmi/<name>   -> raw bytes of one recording
  GET /api/loadout/<name> -> the BMS debrief record (User\\Briefings\\debrief.txt) written when that recording ended
Listens on 127.0.0.1 only, so nothing is exposed to the network.

Usage: python serve.py [--acmi-dir "D:\\Falcon BMS 4.38\\User\\Acmi"] [--port 8765] [--no-browser]
"""
import argparse
import datetime
import http.server
import json
import os
import re
import urllib.parse
import webbrowser
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_ACMI_DIR = Path(r"D:\Falcon BMS 4.38\User\Acmi")
SUFFIXES = (".zip.acmi", ".txt.acmi", ".acmi")
MATCH_SECONDS = 30  # BMS stamps the debrief record when the flight ends, which is when the recording is last written


def parse_debrief(text):
    """Split BMS debrief.txt into records: flight info, events and per-pilot weapon data."""
    records = []
    for chunk in re.split(r"^RECORD BEGIN TIMESTAMP ", text, flags=re.M)[1:]:
        lines = [l.strip() for l in chunk.splitlines()]
        try:
            when = datetime.datetime.strptime(lines[0].rstrip("."), "%m/%d/%Y %H:%M:%S")
        except ValueError:
            continue
        rec = {"time": when.isoformat(), "events": [], "pilots": []}
        pilot = None
        weapon = None
        section = None
        for l in lines[1:]:
            if not l or l.startswith("---"):
                continue
            m = re.match(r"Game is (.+?) type", l)
            if m:
                rec["game"] = m.group(1)
            elif l.startswith("Mission name:"):
                rec["mission"] = l.split(":", 1)[1].strip()
            elif l.startswith("Mission Type:"):
                rec["missionType"] = l.split(":", 1)[1].strip()
            elif l.startswith("Flight Unique Id:"):
                rec["flight"] = l.split(":", 1)[1].strip()
            elif l.startswith("Ac type:"):
                rec["aircraft"] = l.split(":", 1)[1].strip()
            elif l == "FLIGHT EVENTS":
                section = "events"
            elif l.startswith("PILOT SLOT"):
                pilot = {"slot": l.split()[-1].rstrip(":"), "weapons": []}
                rec["pilots"].append(pilot)
                section = "pilot"
            elif section == "events" and l.startswith("Event "):
                rec["events"].append(l[6:].strip())
            elif pilot is not None:
                m = re.match(r"LOADOUT \d+: (.+)", l)
                if m:
                    weapon = {"name": m.group(1).strip(), "start": 0, "fired": 0, "missed": 0, "hit": 0}
                    pilot["weapons"].append(weapon)
                    continue
                m = re.match(r"(Starting Load|Fired|Missed|Hit) *(-?\d*)", l)
                if m and weapon is not None:
                    key = {"Starting Load": "start", "Fired": "fired", "Missed": "missed", "Hit": "hit"}[m.group(1)]
                    weapon[key] = int(m.group(2) or 0)
                    continue
                m = re.match(r"(Callsign|Pilot status|Aircraft status|AA Kills|AG Kills|AS Kills|AN Kills|Shoot At)\s*-?\s*:?\s*(.*)", l)
                if m:
                    pilot[m.group(1)] = m.group(2).lstrip("- ").strip()
        records.append(rec)
    return records


def make_handler(acmi_dir: Path):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(HERE), **kw)

        def log_message(self, fmt, *args):  # keep the console quiet except for errors
            if args and str(args[1]).startswith(("4", "5")):
                super().log_message(fmt, *args)

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def do_GET(self):
            path = urllib.parse.unquote(urllib.parse.urlparse(self.path).path)
            if path == "/api/acmi":
                return self.list_recordings()
            if path.startswith("/api/loadout/"):
                return self.send_loadout(path[len("/api/loadout/"):])
            if path.startswith("/api/acmi/"):
                return self.send_recording(path[len("/api/acmi/"):])
            return super().do_GET()

        def list_recordings(self):
            items = []
            if acmi_dir.is_dir():
                for p in acmi_dir.iterdir():
                    if p.is_file() and p.name.lower().endswith(SUFFIXES):
                        st = p.stat()
                        items.append({"name": p.name, "size": st.st_size, "mtime": st.st_mtime})
            items.sort(key=lambda x: x["mtime"], reverse=True)
            body = json.dumps({"dir": str(acmi_dir), "files": items}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def send_json(self, obj):
            body = json.dumps(obj).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def send_loadout(self, name):
            if not name or name != os.path.basename(name) or not name.lower().endswith(SUFFIXES):
                return self.send_error(400, "bad file name")
            p = acmi_dir / name
            debrief = acmi_dir.parent / "Briefings" / "debrief.txt"
            if not p.is_file():
                return self.send_error(404, "not found")
            if not debrief.is_file():
                return self.send_json({"record": None, "reason": f"{debrief} not found"})
            ended = datetime.datetime.fromtimestamp(p.stat().st_mtime)
            best, best_d = None, MATCH_SECONDS + 1
            for rec in parse_debrief(debrief.read_text(encoding="utf-8", errors="replace")):
                d = abs((datetime.datetime.fromisoformat(rec["time"]) - ended).total_seconds())
                if d < best_d:
                    best, best_d = rec, d
            if best is None:
                return self.send_json({"record": None, "reason": "BMS wrote no debrief record when this recording ended"})
            return self.send_json({"record": best, "offsetSeconds": best_d})

        def send_recording(self, name):
            # Only plain file names inside the ACMI folder; no paths, no traversal.
            if not name or name != os.path.basename(name) or not name.lower().endswith(SUFFIXES):
                return self.send_error(400, "bad file name")
            p = acmi_dir / name
            if not p.is_file():
                return self.send_error(404, "not found")
            data = p.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    return Handler


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--acmi-dir", type=Path, default=DEFAULT_ACMI_DIR)
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-browser", action="store_true")
    args = ap.parse_args()

    server = http.server.ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(args.acmi_dir))
    url = f"http://127.0.0.1:{args.port}/"
    print(f"BMS replay viewer: {url}")
    print(f"Recordings from:   {args.acmi_dir}")
    print("Press Ctrl+C to stop.")
    if not args.no_browser:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
