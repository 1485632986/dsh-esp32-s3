"""Netlist loading: reuse an existing export, else call local `kicad-cli`.

Parses the KiCad XML netlist (`kicad-cli sch export netlist --format kicadxml`)
shape: <components><comp ref value footprint> and
<nets><net code name><node ref pin pinfunction>.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional

EXISTING_NETLIST_NAMES = ("netlist.xml", "netlist.kicad_xml")


@dataclass
class Component:
    ref: str
    value: str
    footprint: str

    @property
    def text(self) -> str:
        return f"{self.ref} {self.value} {self.footprint}".upper()


@dataclass
class Node:
    ref: str
    pin: str
    pinfunction: str

    @property
    def pin_norm(self) -> str:
        raw = self.pinfunction or ""
        # KiCad 10 kicadxml exports pinfunction as "<name>_<pin number>"
        # (uniquified, e.g. "IO0_27", "CC1_A5", "GND_40"); strip the suffix.
        if self.pin and raw.upper().endswith(f"_{self.pin}".upper()):
            raw = raw[: -(len(self.pin) + 1)]
        return normalize_pinfunction(raw)


@dataclass
class Net:
    code: str
    name: str
    nodes: List[Node] = field(default_factory=list)


@dataclass
class Netlist:
    components: Dict[str, Component]
    nets: List[Net]

    def net_of(self, ref: str, pinfunction: str) -> Optional[Net]:
        """Return the net attached to one component pin (by pin function name)."""
        target = normalize_pinfunction(pinfunction)
        for net in self.nets:
            for node in net.nodes:
                if node.ref == ref and node.pin_norm == target:
                    return net
        return None

    def nets_of_component(self, ref: str) -> List[Net]:
        return [net for net in self.nets if any(node.ref == ref for node in net.nodes)]

    def nodes_on(self, net: Net, exclude_ref: Optional[str] = None) -> List[Node]:
        return [node for node in net.nodes if node.ref != exclude_ref]


def normalize_pinfunction(raw: str) -> str:
    """Normalize pin-function spellings: 'IO 19', 'gpio19', 'GPIO_19' -> 'GPIO19'."""
    upper = (raw or "").upper()
    # The ESP32-S3 symbol names GPIO19/GPIO20 as USB_D-/USB_D+.
    if "USB" in upper and "D-" in upper:
        return "GPIO19"
    if "USB" in upper and "D+" in upper:
        return "GPIO20"
    cleaned = re.sub(r"[^A-Za-z0-9]", "", raw or "").upper()
    match = re.fullmatch(r"(?:GPIO|IO)(\d+)", cleaned)
    if match:
        return f"GPIO{int(match.group(1))}"
    return cleaned


def parse_netlist_xml(path: Path) -> Netlist:
    root = ET.fromstring(path.read_text(encoding="utf-8"))
    components: Dict[str, Component] = {}
    for comp in root.iter("comp"):
        ref = comp.get("ref", "")
        value = comp.findtext("value") or ""
        footprint = comp.findtext("footprint") or ""
        components[ref] = Component(ref, value, footprint)
    nets: List[Net] = []
    for net_el in root.iter("net"):
        net = Net(code=net_el.get("code", ""), name=net_el.get("name", ""))
        for node_el in net_el.iter("node"):
            net.nodes.append(Node(
                ref=node_el.get("ref", ""),
                pin=node_el.get("pin", ""),
                pinfunction=node_el.get("pinfunction", ""),
            ))
        nets.append(net)
    return Netlist(components=components, nets=nets)


def _find_schematic(project_dir: Path) -> Optional[Path]:
    candidates = sorted(project_dir.glob("*.kicad_sch"))
    return candidates[0] if candidates else None


def find_kicad_cli() -> Optional[str]:
    """Locate `kicad-cli` across platforms.

    Order: `KICAD_CLI` env override, PATH, then well-known install locations —
    the macOS app bundle is not on PATH by default, and Windows KiCad installs
    into versioned Program Files directories.
    """
    override = os.environ.get("KICAD_CLI")
    if override and Path(override).exists():
        return override
    on_path = shutil.which("kicad-cli")
    if on_path:
        return on_path
    candidates: List[str] = []
    home = Path.home()
    if sys.platform == "darwin":
        for root in (Path("/Applications"), home / "Applications"):
            for pattern in ("KiCad/KiCad.app/Contents/MacOS/kicad-cli", "KiCad*.app/Contents/MacOS/kicad-cli"):
                candidates.extend(str(p) for p in sorted(root.glob(pattern), reverse=True))
    elif sys.platform == "win32":
        for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)")):
            if base:
                candidates.extend(str(p) for p in sorted(Path(base).glob("KiCad/*/bin/kicad-cli.exe"), reverse=True))
    else:
        candidates.extend(["/usr/bin/kicad-cli", "/usr/local/bin/kicad-cli", "/opt/kicad/bin/kicad-cli"])
    for candidate in candidates:
        if Path(candidate).exists():
            return candidate
    return None


def load_netlist(project_dir: Path, configured: Optional[str] = None) -> "tuple[Netlist, str]":
    """Load the project netlist.

    When `configured` is set (the optional `netlist` field of
    `esp32s3-board.json`, absolute or project-relative) that file is used
    as-is. Otherwise reuses an existing export (`netlist.xml`) when present,
    then falls back to exporting one with the local `kicad-cli`. Returns the
    netlist and its source label.
    """
    if configured:
        candidate = Path(configured)
        if not candidate.is_absolute():
            candidate = project_dir / candidate
        if not candidate.exists():
            raise FileNotFoundError(
                f'configured netlist not found: {candidate} (esp32s3-board.json "netlist")'
            )
        return parse_netlist_xml(candidate), f"configured netlist {configured}"

    for name in EXISTING_NETLIST_NAMES:
        candidate = project_dir / name
        if candidate.exists():
            return parse_netlist_xml(candidate), f"existing export {name}"

    schematic = _find_schematic(project_dir)
    if schematic is None:
        raise FileNotFoundError(f"no netlist export and no *.kicad_sch in {project_dir}")
    kicad_cli = find_kicad_cli()
    if kicad_cli is None:
        raise FileNotFoundError(
            "no netlist export found and kicad-cli is not available (PATH or KICAD_CLI); "
            "export one with: kicad-cli sch export netlist --format kicadxml -o netlist.xml <sch>"
        )
    out = project_dir / "netlist.xml"
    command = [kicad_cli, "sch", "export", "netlist", "--format", "kicadxml", "-o", str(out), str(schematic)]
    result = subprocess.run(command, capture_output=True, text=True, timeout=120)
    if result.returncode != 0 or not out.exists():
        raise RuntimeError(f"kicad-cli netlist export failed: {result.stderr.strip()[:400]}")
    return parse_netlist_xml(out), "exported with kicad-cli"
