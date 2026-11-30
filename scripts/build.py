"""Pack the CSV into static map assets and write the Worker dataset metadata."""

import csv
import hashlib
import json
import shutil
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CSV = ROOT / "ALL_final_detections_combined.csv"
DIST = ROOT / "dist"
RECORD = struct.Struct("<iiHHHH")


def build():
    leaflet = ROOT / "node_modules/leaflet"
    if not (leaflet / "dist/leaflet.js").is_file():
        raise SystemExit("Run npm ci (or npm install) before building.")
    if DIST.exists():
        shutil.rmtree(DIST)
    shutil.copytree(ROOT / "web", DIST)
    shutil.copytree(leaflet / "dist", DIST / "leaflet", ignore=shutil.ignore_patterns("*-src*", "*.map"))
    shutil.copyfile(leaflet / "LICENSE", DIST / "leaflet/LICENSE")

    files = {}
    count = lagoon_count = 0
    west, south, east, north = 180, 90, -180, -90
    dataset = hashlib.sha256()
    with CSV.open(encoding="utf-8-sig", newline="") as source, (DIST / "points.bin").open("wb") as output:
        for count, row in enumerate(csv.DictReader(source), start=1):
            source_file = row["source_file"]
            try:
                lon, lat = float(row["lon"]), float(row["lat"])
                cafo, lagoon = int(row["CAFO_label"]), int(row["Lagoon_label"])
                confidence = float(row["CAFO_probability"])
                lagoon_confidence = float(row["Lagoon_probability"])
                if not (
                    -180 <= lon <= 180 and -85 <= lat <= 85 and
                    cafo in (0, 1) and lagoon in (0, 1) and
                    0 <= confidence <= 1 and 0 <= lagoon_confidence <= 1
                ):
                    raise ValueError("Coordinates, labels, or probabilities out of range")
                record = RECORD.pack(
                    round(lon * 1_000_000), round(lat * 1_000_000),
                    round(confidence * 10_000), round(lagoon_confidence * 10_000),
                    files.setdefault(source_file, len(files)), cafo | lagoon << 1,
                )
            except (ValueError, TypeError, struct.error) as exc:
                raise SystemExit(f"Invalid CSV record {count}: {exc}") from exc
            output.write(record)
            dataset.update(record)
            west, south, east, north = min(west, lon), min(south, lat), max(east, lon), max(north, lat)
            lagoon_count += lagoon

    if not count:
        raise SystemExit("The CSV contains no detections.")

    sources = json.dumps(list(files), separators=(",", ":"))
    dataset.update(sources.encode())
    summary = {"version": dataset.hexdigest()[:24], "count": count}
    (ROOT / "src/dataset.generated.json").write_text(json.dumps(summary) + "\n")
    (DIST / "dataset.json").write_text(json.dumps({
        **summary, "lagoonCount": lagoon_count, "bounds": [[south, west], [north, east]], "sources": list(files)
    }, separators=(",", ":")) + "\n")
    # A versioned path keeps cached map data and metadata consistent across deployments.
    (DIST / "points.bin").rename(DIST / f"points-{summary['version']}.bin")
    print(f"Built {count:,} detections from {len(files):,} source files.")


if __name__ == "__main__":
    build()
