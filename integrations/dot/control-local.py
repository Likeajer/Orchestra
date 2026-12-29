"""The optional Windows runner requires explicit, local, operator-reviewed binary pins."""
import json
import os
from pathlib import Path

config = Path(os.environ["ORCHESTRA_TOOLCHAIN"])
if not config.is_absolute():
    raise ValueError("Invalid toolchain configuration")
pins = json.loads(config.read_text(encoding="utf-8-sig"))
NODE, HOST = Path(pins["node"]), Path(pins["codex"])
if not NODE.is_absolute() or not HOST.is_absolute():
    raise ValueError("Runtime paths must be absolute")
NODE_SHA256, HOST_SHA256 = pins["nodeSha256"], pins["codexSha256"]
