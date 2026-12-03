"""Read and normalize `esp32s3-board.json` (module variant + GPIO ledger)."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Optional, Tuple

BOARD_META_FILE = "esp32s3-board.json"

# Octal-PSRAM variants pin the PSRAM bus onto GPIO33-GPIO37 internally.
OCTAL_PSRAM_VARIANTS = {"N8R2", "N16R8"}


@dataclass
class BoardMeta:
    board_name: str
    module_variant: str
    module_mpn: str
    octal_psram: bool
    antenna_keepout: Optional[Tuple[float, float, float, float]]
    #: Optional custom netlist path from the `netlist` field of
    #: `esp32s3-board.json` (absolute, or relative to the project dir).
    netlist_path: Optional[str] = None


def _parse_keepout(raw: object) -> Optional[Tuple[float, float, float, float]]:
    if not isinstance(raw, dict):
        return None
    keys = ("x1", "y1", "x2", "y2")
    if not all(isinstance(raw.get(k), (int, float)) for k in keys):
        return None
    return (float(raw["x1"]), float(raw["y1"]), float(raw["x2"]), float(raw["y2"]))


def load_board_meta(project_dir: Path) -> BoardMeta:
    """Load board metadata written by `esp32s3_init_workspace`.

    Missing or minimal metadata is tolerated with a safe default (N8R2-class
    octal PSRAM), because older projects may predate the ledger file.
    """
    meta_path = project_dir / BOARD_META_FILE
    if not meta_path.exists():
        return BoardMeta("unknown", "N8R2", "ESP32-S3-WROOM-1-N8R2", True, None)
    data = json.loads(meta_path.read_text(encoding="utf-8"))
    module = data.get("module") or {}
    variant = str(module.get("variant") or "N8R2")
    mpn = str(module.get("mpn") or f"ESP32-S3-WROOM-1-{variant}")
    netlist = data.get("netlist")
    return BoardMeta(
        board_name=str(data.get("boardName") or project_dir.name),
        module_variant=variant,
        module_mpn=mpn,
        octal_psram=variant in OCTAL_PSRAM_VARIANTS,
        antenna_keepout=_parse_keepout((module or {}).get("antennaKeepout")),
        netlist_path=str(netlist) if isinstance(netlist, str) and netlist.strip() else None,
    )
