"""Minimal `.kicad_pcb` s-expression reader for the RF antenna keepout rule.

Only the geometry RF-01 needs: footprints (position/rotation/reference), nets,
track segments, vias, and zone polygons. Not a KiCad editor — file editing
belongs to the dsh-kicad base plugin.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import List, Optional, Tuple

Point = Tuple[float, float]

# ESP32-S3-WROOM-1 module geometry (mm), footprint origin at module center.
MODULE_WIDTH = 18.0
MODULE_LENGTH = 25.5
# Keepout strip: the last 6.5 mm of the module on the antenna end (local +Y),
# matching Espressif's "no copper under/around the antenna" guideline.
ANTENNA_DEFAULT = (-MODULE_WIDTH / 2, MODULE_LENGTH / 2 - 6.5, MODULE_WIDTH / 2, MODULE_LENGTH / 2)


@dataclass
class Footprint:
    name: str
    reference: str
    value: str
    at: Point
    rotation: float


@dataclass
class Segment:
    start: Point
    end: Point
    width: float
    net: int
    layer: str


@dataclass
class Via:
    at: Point
    net: int


@dataclass
class Zone:
    net: int
    net_name: str
    layer: str
    polygon: List[Point]


@dataclass
class Board:
    footprints: List[Footprint] = field(default_factory=list)
    segments: List[Segment] = field(default_factory=list)
    vias: List[Via] = field(default_factory=list)
    zones: List[Zone] = field(default_factory=list)
    net_names: dict = field(default_factory=dict)

    def module(self) -> Optional[Footprint]:
        for fp in self.footprints:
            if "ESP32-S3-WROOM" in fp.value.upper() or "ESP32-S3-WROOM" in fp.name.upper():
                return fp
        for fp in self.footprints:
            if fp.reference.upper() == "U1":
                return fp
        return None


# ---------------------------------------------------------------------------
# s-expression parsing
# ---------------------------------------------------------------------------

_TOKEN = re.compile(r'"(?:[^"\\]|\\.)*"|[()]|[^\s()]+')


def parse_sexpr(text: str):
    """Parse one s-expression document into nested Python lists/strings."""
    tokens = _TOKEN.findall(text)
    stack: List[list] = []
    root: list = []
    current = root
    for token in tokens:
        if token == "(":
            new: list = []
            current.append(new)
            stack.append(current)
            current = new
        elif token == ")":
            if stack:
                current = stack.pop()
        else:
            if token.startswith('"') and token.endswith('"'):
                token = token[1:-1].replace('\\"', '"').replace("\\\\", "\\")
            current.append(token)
    return root


def _children(node: list, head: str) -> List[list]:
    return [item for item in node if isinstance(item, list) and item and item[0] == head]


def _child(node: list, head: str) -> Optional[list]:
    kids = _children(node, head)
    return kids[0] if kids else None


def _num(value: str) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def _property(fp: list, name: str) -> str:
    for prop in _children(fp, "property"):
        if len(prop) >= 3 and prop[1] == name:
            return str(prop[2])
    for text in _children(fp, "fp_text"):
        if len(text) >= 3 and text[1] == name.lower():
            return str(text[2])
    return ""


def load_board(path: Path) -> Board:
    root = parse_sexpr(path.read_text(encoding="utf-8"))
    board = Board()
    container = root[0] if root and isinstance(root[0], list) else root
    for net in _children(container, "net"):
        if len(net) >= 3:
            board.net_names[int(_num(str(net[1])))] = str(net[2])
    for fp in _children(container, "footprint"):
        at = _child(fp, "at") or ["at", "0", "0"]
        board.footprints.append(Footprint(
            name=str(fp[1]) if len(fp) > 1 else "",
            reference=_property(fp, "Reference"),
            value=_property(fp, "Value"),
            at=(_num(str(at[1])), _num(str(at[2]))) if len(at) >= 3 else (0.0, 0.0),
            rotation=_num(str(at[3])) if len(at) >= 4 else 0.0,
        ))
    for seg in _children(container, "segment"):
        start = _child(seg, "start") or ["start", "0", "0"]
        end = _child(seg, "end") or ["end", "0", "0"]
        width = _child(seg, "width") or ["width", "0"]
        net = _child(seg, "net") or ["net", "0"]
        layer = _child(seg, "layer") or ["layer", "F.Cu"]
        board.segments.append(Segment(
            start=(_num(str(start[1])), _num(str(start[2]))),
            end=(_num(str(end[1])), _num(str(end[2]))),
            width=_num(str(width[1])),
            net=int(_num(str(net[1]))),
            layer=str(layer[1]),
        ))
    for via in _children(container, "via"):
        at = _child(via, "at") or ["at", "0", "0"]
        net = _child(via, "net") or ["net", "0"]
        board.vias.append(Via(at=(_num(str(at[1])), _num(str(at[2]))), net=int(_num(str(net[1])))))
    for zone in _children(container, "zone"):
        net = _child(zone, "net") or ["net", "0"]
        net_name = _child(zone, "net_name") or ["net_name", ""]
        layer = _child(zone, "layer") or ["layer", "F.Cu"]
        polygon: List[Point] = []
        for poly in _children(zone, "polygon"):
            pts = _child(poly, "pts")
            if pts:
                for xy in _children(pts, "xy"):
                    if len(xy) >= 3:
                        polygon.append((_num(str(xy[1])), _num(str(xy[2]))))
        board.zones.append(Zone(
            net=int(_num(str(net[1]))),
            net_name=str(net_name[1]) if len(net_name) > 1 else "",
            layer=str(layer[1]),
            polygon=polygon,
        ))
    return board


# ---------------------------------------------------------------------------
# Antenna keepout geometry
# ---------------------------------------------------------------------------

def antenna_polygon(module: Footprint, keepout: Optional[Tuple[float, float, float, float]] = None) -> List[Point]:
    """Board-coordinate corners of the antenna keepout rectangle."""
    x1, y1, x2, y2 = keepout if keepout else ANTENNA_DEFAULT
    angle = math.radians(module.rotation)
    cos_a, sin_a = math.cos(angle), math.sin(angle)
    corners: List[Point] = []
    for lx, ly in ((x1, y1), (x2, y1), (x2, y2), (x1, y2)):
        bx = module.at[0] + lx * cos_a - ly * sin_a
        by = module.at[1] + lx * sin_a + ly * cos_a
        corners.append((bx, by))
    return corners


def _point_in_polygon(point: Point, polygon: List[Point]) -> bool:
    x, y = point
    inside = False
    count = len(polygon)
    for i in range(count):
        x1, y1 = polygon[i]
        x2, y2 = polygon[(i + 1) % count]
        if (y1 > y) != (y2 > y):
            cross_x = x1 + (y - y1) * (x2 - x1) / (y2 - y1)
            if x < cross_x:
                inside = not inside
    return inside


def _segments_intersect(a1: Point, a2: Point, b1: Point, b2: Point) -> bool:
    def orient(p: Point, q: Point, r: Point) -> float:
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])

    o1, o2 = orient(a1, a2, b1), orient(a1, a2, b2)
    o3, o4 = orient(b1, b2, a1), orient(b1, b2, a2)
    if (o1 > 0) != (o2 > 0) and (o3 > 0) != (o4 > 0):
        return True
    return False


def polygon_intersects(poly_a: List[Point], poly_b: List[Point]) -> bool:
    """Whether two polygons overlap (edge crossing or containment)."""
    if any(_point_in_polygon(p, poly_b) for p in poly_a):
        return True
    if any(_point_in_polygon(p, poly_a) for p in poly_b):
        return True
    for i in range(len(poly_a)):
        a1, a2 = poly_a[i], poly_a[(i + 1) % len(poly_a)]
        for j in range(len(poly_b)):
            b1, b2 = poly_b[j], poly_b[(j + 1) % len(poly_b)]
            if _segments_intersect(a1, a2, b1, b2):
                return True
    return False


def segment_intersects_polygon(start: Point, end: Point, polygon: List[Point]) -> bool:
    if _point_in_polygon(start, polygon) or _point_in_polygon(end, polygon):
        return True
    for i in range(len(polygon)):
        if _segments_intersect(start, end, polygon[i], polygon[(i + 1) % len(polygon)]):
            return True
    return False
