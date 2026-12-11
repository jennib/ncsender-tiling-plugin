"""Assemble the self-contained ncSender 2 plugin and installation ZIP."""

import json
from pathlib import Path
import re
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parent
manifest_text = (ROOT / "manifest.json").read_text(encoding="utf-8")
manifest = json.loads(manifest_text)
plugin = ROOT / "dist" / manifest["id"]
plugin.mkdir(parents=True, exist_ok=True)
engine = re.sub(
    r"^export \{[^{}]+\};\s*$",
    "",
    (ROOT / "gcode.js").read_text(encoding="utf-8"),
    flags=re.MULTILINE,
)
html = (ROOT / "dialog.html").read_text(encoding="utf-8")
script = (ROOT / "dialog.js").read_text(encoding="utf-8")
(plugin / "manifest.json").write_text(manifest_text, encoding="utf-8")
(plugin / manifest["configUi"]).write_text(
    html + "\n<script>\n(() => {\n'use strict';\n" + engine + "\n" + script + "\n})();\n</script>\n",
    encoding="utf-8",
)
files = ["manifest.json", manifest["configUi"]]
if icon := manifest.get("icon"):
    (plugin / icon).write_bytes((ROOT / icon).read_bytes())
    files.append(icon)
archive = plugin.parent / f"{manifest['id']}_v{manifest['version']}.zip"
with ZipFile(archive, "w", compression=ZIP_DEFLATED) as zip_file:
    for filename in files:
        zip_file.write(plugin / filename, f"{plugin.name}/{filename}")
print(archive.relative_to(ROOT))
