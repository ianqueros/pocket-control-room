# /// script
# dependencies = ["fonttools==4.62.1", "brotli==1.2.0"]
# ///
"""Run with uv run app/scripts/subset-symbols.py after installing app packages."""

import re
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

app = Path(__file__).resolve().parents[1]
package = app / "node_modules" / "material-symbols"
icon_source = app / "src" / "shared" / "components" / "Icon.tsx"
codepoints = [int(code, 16) for code in re.findall(r"\\u([0-9a-f]{4})", icon_source.read_text())]
font = TTFont(package / "material-symbols-rounded.woff2", recalcTimestamp=False)
if not codepoints or not set(codepoints) <= font.getBestCmap().keys():
    raise ValueError("Icon.tsx must list valid Material Symbols codepoints")
font = instantiateVariableFont(font, {"FILL": 0, "GRAD": 0, "opsz": 24, "wght": 500})
options = subset.Options()
options.layout_features = []
subsetter = subset.Subsetter(options=options)
subsetter.populate(unicodes=codepoints)
subsetter.subset(font)
output = app / "src" / "shared" / "assets"
font.save(output / "material-symbols-rounded.woff2")
(output / "material-symbols-LICENSE.txt").write_bytes((package / "LICENSE").read_bytes())
