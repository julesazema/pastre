#!/usr/bin/env python3
"""Writes the updater manifest (latest.json) for a release.

usage: latest-json.py VERSION BUNDLE_DIR BASE_URL NOTES_FILE > latest.json

BUNDLE_DIR is target/release/bundle (with appimage/, deb/ and nsis/, each file next to
its .sig). The updater picks `linux-x86_64-<bundle>` for the way the app was
installed; plain `linux-x86_64` (the AppImage) is the fallback. `windows-x86_64`
is the app for another computer (apps/remote).
"""
import datetime
import json
import pathlib
import sys

version, bundle_dir, base_url, notes_file = sys.argv[1:5]
bundle = pathlib.Path(bundle_dir)


def entry(path: pathlib.Path) -> dict:
    sig = path.with_name(path.name + ".sig").read_text().strip()
    return {"signature": sig, "url": f"{base_url}/{path.name}"}


appimage = entry(bundle / "appimage" / f"Pastre_{version}_amd64.AppImage")
deb = entry(bundle / "deb" / f"Pastre_{version}_amd64.deb")
windows = entry(bundle / "nsis" / f"Pastre_{version}_x64-setup.exe")
manifest = {
    "version": version,
    "notes": pathlib.Path(notes_file).read_text().strip(),
    "pub_date": datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat(),
    "platforms": {
        "linux-x86_64": appimage,
        "linux-x86_64-appimage": appimage,
        "linux-x86_64-deb": deb,
        "windows-x86_64": windows,
    },
}
json.dump(manifest, sys.stdout, indent=2)
print()
