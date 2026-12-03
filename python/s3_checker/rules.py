"""The five ESP32-S3-specific fatal rules.

Generic ERC/DRC stays with the dsh-kicad base; everything here is a rule that
generic checks cannot express: octal-PSRAM pin theft, strapping hazards, USB
pin mapping/polarity, CC resistor wiring, and the antenna copper keepout.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import List, Optional

from .board_meta import BoardMeta
from .netlist import Component, Net, Netlist
from .pcb import (
    Board,
    antenna_polygon,
    polygon_intersects,
    segment_intersects_polygon,
    _point_in_polygon,
)

OCTAL_PSRAM_PINS = ("GPIO35", "GPIO36", "GPIO37")
STRAP_PINS_NO_PULLUP = ("GPIO45", "GPIO46")

GND_NAMES = {"GND", "GNDA", "AGND", "DGND", "VSS", "0V", "GNDPWR"}
VCC_NAMES = {"3V3", "+3V3", "3.3V", "VCC", "VDD", "VDD3V3", "3V3A"}

CC_TARGET_OHMS = 5100.0
CC_TOLERANCE = 0.05


@dataclass
class Issue:
    rule_id: str
    severity: str  # "fatal" | "warning"
    component: str
    net: str
    message: str
    fix_hint: str

    def to_json(self) -> dict:
        return {
            "rule_id": self.rule_id,
            "severity": self.severity,
            "component": self.component,
            "net": self.net,
            "message": self.message,
            "fix_hint": self.fix_hint,
        }


@dataclass
class CheckReport:
    issues: List[Issue] = field(default_factory=list)

    @property
    def fatal(self) -> int:
        return sum(1 for issue in self.issues if issue.severity == "fatal")

    @property
    def warning(self) -> int:
        return sum(1 for issue in self.issues if issue.severity == "warning")

    @property
    def passed(self) -> bool:
        return self.fatal == 0

    def to_json(self) -> dict:
        return {
            "passed": self.passed,
            "summary": {"fatal": self.fatal, "warning": self.warning},
            "issues": [issue.to_json() for issue in self.issues],
        }


# ---------------------------------------------------------------------------
# Classification helpers
# ---------------------------------------------------------------------------

def is_gnd_net(name: str) -> bool:
    upper = name.upper()
    return upper in GND_NAMES or upper.endswith("GND")


def is_3v3_net(name: str) -> bool:
    upper = name.upper().replace(" ", "")
    return upper in VCC_NAMES or "3V3" in upper or "3.3" in upper


def parse_ohms(value: str) -> Optional[float]:
    """Parse '5.1k', '5K1', '10k', '100R', '5100' into ohms."""
    text = value.strip().upper().replace("Ω", "").replace("OHM", "")
    k51 = re.fullmatch(r"(\d+)[KMR](\d+)", text)
    if k51:
        return float(f"{k51.group(1)}.{k51.group(2)}") * {"K": 1e3, "M": 1e6, "R": 1}[text[len(k51.group(1))]]
    plain = re.fullmatch(r"(\d+(?:\.\d+)?)([KMR]?)", text)
    if plain:
        number = float(plain.group(1))
        return number * {"": 1.0, "K": 1e3, "M": 1e6, "R": 1.0}[plain.group(2)]
    return None


def is_resistor(comp: Component) -> bool:
    return "RESISTOR" in comp.text or re.fullmatch(r"R_?\d*", comp.value.strip(), re.I) is not None


def is_switch(comp: Component) -> bool:
    return "BUTTON" in comp.text or "SWITCH" in comp.text or comp.value.strip().upper().startswith("SW")


def is_led(comp: Component) -> bool:
    return "LED" in comp.text and "WS2812" not in comp.text


def is_testpoint(comp: Component) -> bool:
    return "TESTPOINT" in comp.text or comp.value.strip().upper() in {"TP", "TESTPOINT"}


def is_usb_c(comp: Component) -> bool:
    return "USB_C" in comp.text or "USB-C" in comp.text or "TYPE-C" in comp.text


def find_module(netlist: Netlist) -> Optional[Component]:
    for comp in netlist.components.values():
        if "ESP32-S3-WROOM" in comp.text:
            return comp
    return netlist.components.get("U1")


def other_net_of(netlist: Netlist, ref: str, net: Net) -> Optional[Net]:
    """The net on the two-pin component's opposite terminal."""
    for candidate in netlist.nets_of_component(ref):
        if candidate.name != net.name:
            return candidate
    return None


def classify_usb_pin(raw: str) -> Optional[str]:
    """Map a USB-C pin function to 'D-' / 'D+' / 'CC1' / 'CC2'."""
    cleaned = re.sub(r"[\s_]", "", (raw or "")).upper()
    if cleaned in {"CC1", "CC_1"}:
        return "CC1"
    if cleaned in {"CC2", "CC_2"}:
        return "CC2"
    if cleaned.startswith("DN") or cleaned in {"D-", "D−", "DMINUS"}:
        return "D-"
    if cleaned.startswith("DP") or cleaned in {"D+", "DPLUS"}:
        return "D+"
    return None


# ---------------------------------------------------------------------------
# Rules
# ---------------------------------------------------------------------------

def rule_pin01(netlist: Netlist, meta: BoardMeta) -> List[Issue]:
    """Octal-PSRAM variants must leave GPIO35/36/37 unconnected externally."""
    issues: List[Issue] = []
    if not meta.octal_psram:
        return issues
    module = find_module(netlist)
    if module is None:
        return issues
    for pin in OCTAL_PSRAM_PINS:
        net = netlist.net_of(module.ref, pin)
        if net is None:
            continue
        externals = netlist.nodes_on(net, exclude_ref=module.ref)
        if externals:
            refs = ", ".join(sorted({node.ref for node in externals}))
            issues.append(Issue(
                rule_id="PIN-01",
                severity="fatal",
                component=refs,
                net=net.name,
                message=f"{pin} 属于 {meta.module_variant} 的 octal PSRAM 总线，却连接了外部器件 {refs}",
                fix_hint=f"断开 {pin} 的外部连接并改用其他 GPIO（见 esp32s3-board.json 的 free 列表）",
            ))
    return issues


def rule_pin02(netlist: Netlist, meta: BoardMeta) -> List[Issue]:
    """GPIO45/46 must not be pulled up to 3V3; GPIO0 needs a download path."""
    issues: List[Issue] = []
    module = find_module(netlist)
    if module is None:
        return issues

    for pin in STRAP_PINS_NO_PULLUP:
        net = netlist.net_of(module.ref, pin)
        if net is None:
            continue
        for node in netlist.nodes_on(net, exclude_ref=module.ref):
            comp = netlist.components.get(node.ref)
            if comp is None or not is_resistor(comp):
                continue
            other = other_net_of(netlist, node.ref, net)
            if other is not None and is_3v3_net(other.name):
                issues.append(Issue(
                    rule_id="PIN-02",
                    severity="fatal",
                    component=node.ref,
                    net=net.name,
                    message=f"{pin} 通过 {node.ref} 上拉到 {other.name}，会破坏 strapping 电平",
                    fix_hint=f"移除 {pin} 的上拉电阻；如需默认电平改用下拉或让其悬空",
                ))

    boot_net = netlist.net_of(module.ref, "GPIO0")
    if boot_net is None:
        issues.append(Issue(
            rule_id="PIN-02",
            severity="fatal",
            component=module.ref,
            net="",
            message="GPIO0 未引出，无法进入下载模式",
            fix_hint="将 GPIO0 引出到 BOOT 按键（对 GND）或至少一个测试点",
        ))
        return issues
    has_path = False
    for node in netlist.nodes_on(boot_net, exclude_ref=module.ref):
        comp = netlist.components.get(node.ref)
        if comp is None:
            continue
        if is_testpoint(comp):
            has_path = True
        elif is_resistor(comp) or is_switch(comp):
            other = other_net_of(netlist, node.ref, boot_net)
            if other is not None and is_gnd_net(other.name):
                has_path = True
    if not has_path:
        issues.append(Issue(
            rule_id="PIN-02",
            severity="fatal",
            component=module.ref,
            net=boot_net.name,
            message="GPIO0 缺少进入下载模式的下拉通路（电阻到 GND、按键到 GND 或测试点）",
            fix_hint="为 GPIO0 增加 BOOT 按键对 GND、下拉电阻或测试点",
        ))
    return issues


def _usb_mapping_issues(netlist: Netlist) -> List[Issue]:
    """USB-01: GPIO19/20 must map to DN/DP pins correctly and completely."""
    issues: List[Issue] = []
    module = find_module(netlist)
    usb = next((comp for comp in netlist.components.values() if is_usb_c(comp)), None)
    if module is None or usb is None:
        return issues

    minus_net = netlist.net_of(module.ref, "GPIO19")
    plus_net = netlist.net_of(module.ref, "GPIO20")
    for pin, net in (("GPIO19", minus_net), ("GPIO20", plus_net)):
        if net is None:
            issues.append(Issue(
                rule_id="USB-01",
                severity="fatal",
                component=module.ref,
                net="",
                message=f"{pin} 未连接到 USB-C 数据网络",
                fix_hint=f"将 {pin}（{'D-' if pin == 'GPIO19' else 'D+'}）接到 USB-C 对应数据引脚",
            ))
    if minus_net is None or plus_net is None:
        return issues

    pins = {"D-": [], "D+": []}
    for node in netlist.nets_of_component(usb.ref):
        for child in node.nodes:
            if child.ref == usb.ref:
                role = classify_usb_pin(child.pinfunction)
                if role in pins:
                    pins[role].append((child.pinfunction, node))

    for role, expected in (("D-", minus_net), ("D+", plus_net)):
        for pin_name, net in pins[role]:
            if net.name != expected.name:
                issues.append(Issue(
                    rule_id="USB-01",
                    severity="fatal",
                    component=usb.ref,
                    net=net.name,
                    message=f"USB-C {pin_name} 接至网络 {net.name}，而 {expected.name} 是 {role} 应在网络 {'GPIO19(D-)' if role == 'D-' else 'GPIO20(D+)'} 上——反接或错接",
                    fix_hint=f"将 {pin_name} 与 {'GPIO19' if role == 'D-' else 'GPIO20'} 同网，勿反接 D+/D-",
                ))

    for role, expected, gpio in (("D-", minus_net, "GPIO19"), ("D+", plus_net, "GPIO20")):
        names = [pin_name for pin_name, _ in pins[role]]
        on_expected = {pin_name for pin_name, net in pins[role] if net.name == expected.name}
        if len(names) >= 2 and len(on_expected) == 1:
            missing = [name for name in names if name not in on_expected]
            issues.append(Issue(
                rule_id="USB-01",
                severity="fatal",
                component=usb.ref,
                net=expected.name,
                message=f"USB-C {role} 仅接单面引脚（{next(iter(on_expected))} 已接，{', '.join(missing)} 未接）",
                fix_hint=f"Type-C 可翻转，{role} 的两面引脚（如 DN1/DN2）必须同时接到 {gpio} 同一网络",
            ))
    return issues


def rule_usb01(netlist: Netlist, meta: BoardMeta) -> List[Issue]:
    return _usb_mapping_issues(netlist)


def rule_usb02(netlist: Netlist, meta: BoardMeta) -> List[Issue]:
    """USB-02: CC1 and CC2 each need their own 5.1k resistor to GND."""
    issues: List[Issue] = []
    module = find_module(netlist)
    usb = next((comp for comp in netlist.components.values() if is_usb_c(comp)), None)
    if usb is None:
        return issues

    cc_nets = {}
    for net in netlist.nets_of_component(usb.ref):
        for node in net.nodes:
            if node.ref == usb.ref:
                role = classify_usb_pin(node.pinfunction)
                if role in ("CC1", "CC2"):
                    cc_nets[role] = net

    for role in ("CC1", "CC2"):
        if role not in cc_nets:
            issues.append(Issue(
                rule_id="USB-02",
                severity="fatal",
                component=usb.ref,
                net="",
                message=f"USB-C 缺少 {role} 引脚连接",
                fix_hint=f"将 {role} 引脚引出并接独立 5.1kΩ 下拉到 GND",
            ))
    if len(cc_nets) == 2 and cc_nets["CC1"].name == cc_nets["CC2"].name:
        issues.append(Issue(
            rule_id="USB-02",
            severity="fatal",
            component=usb.ref,
            net=cc_nets["CC1"].name,
            message="CC1 与 CC2 短接共用同一网络/电阻——主机无法识别插头方向",
            fix_hint="CC1、CC2 必须是两个独立网络，各自串联一颗 5.1kΩ 到 GND",
        ))
        return issues

    shared_refs = {}
    for role, net in cc_nets.items():
        qualifying = []
        for node in netlist.nodes_on(net, exclude_ref=usb.ref):
            comp = netlist.components.get(node.ref)
            if comp is None or not is_resistor(comp):
                continue
            other = other_net_of(netlist, node.ref, net)
            if other is not None and is_gnd_net(other.name):
                qualifying.append((node.ref, comp.value))
        if not qualifying:
            issues.append(Issue(
                rule_id="USB-02",
                severity="fatal",
                component=usb.ref,
                net=net.name,
                message=f"{role}（网络 {net.name}）缺少串联到 GND 的 5.1kΩ 下拉电阻",
                fix_hint=f"为 {role} 增加独立 5.1kΩ 1% 电阻到 GND，不与另一路共用",
            ))
            continue
        for ref, value in qualifying:
            shared_refs.setdefault(ref, []).append(role)
            ohms = parse_ohms(value)
            if ohms is None or abs(ohms - CC_TARGET_OHMS) / CC_TARGET_OHMS > CC_TOLERANCE:
                issues.append(Issue(
                    rule_id="USB-02",
                    severity="fatal",
                    component=ref,
                    net=net.name,
                    message=f"{role} 下拉 {ref} 阻值为 {value}，不是 5.1kΩ",
                    fix_hint="Type-C UFP 识别电阻必须为 5.1kΩ ±5%",
                ))
    for ref, roles in shared_refs.items():
        if len(roles) > 1:
            issues.append(Issue(
                rule_id="USB-02",
                severity="fatal",
                component=ref,
                net="",
                message=f"{ref} 被 CC1/CC2 共用（{', '.join(roles)}）",
                fix_hint="CC1、CC2 各用一颗独立 5.1kΩ 电阻",
            ))
    return issues


def rule_rf01(board: Optional[Board], meta: BoardMeta) -> List[Issue]:
    """RF-01: no copper (tracks/vias/zones) inside the antenna projection."""
    issues: List[Issue] = []
    if board is None:
        return issues
    module = board.module()
    if module is None:
        issues.append(Issue(
            rule_id="RF-01",
            severity="warning",
            component="",
            net="",
            message="*.kicad_pcb 中未找到 ESP32-S3 模组封装，跳过天线净空检查",
            fix_hint="确认 PCB 中已放置 ESP32-S3-WROOM-1 封装（Value 或库名包含 ESP32-S3-WROOM）",
        ))
        return issues

    keepout = antenna_polygon(module, meta.antenna_keepout)
    label = f"{module.reference} 天线净空区"

    def net_label(net_id: int) -> str:
        return board.net_names.get(net_id, f"#{net_id}")

    for seg in board.segments:
        if segment_intersects_polygon(seg.start, seg.end, keepout):
            issues.append(Issue(
                rule_id="RF-01",
                severity="fatal",
                component=module.reference,
                net=net_label(seg.net),
                message=f"{label} 内存在走线（{seg.layer}，网络 {net_label(seg.net)}）",
                fix_hint="将走线移出天线投影区；天线下方所有铜层必须净空",
            ))
    for via in board.vias:
        if _point_in_polygon(via.at, keepout):
            issues.append(Issue(
                rule_id="RF-01",
                severity="fatal",
                component=module.reference,
                net=net_label(via.net),
                message=f"{label} 内存在过孔（网络 {net_label(via.net)}）",
                fix_hint="移除天线投影区内的过孔",
            ))
    for zone in board.zones:
        if zone.polygon and polygon_intersects(zone.polygon, keepout):
            issues.append(Issue(
                rule_id="RF-01",
                severity="fatal",
                component=module.reference,
                net=zone.net_name or net_label(zone.net),
                message=f"{label} 内存在铺铜（{zone.layer}，网络 {zone.net_name or net_label(zone.net)}）",
                fix_hint="为天线投影区建立铺铜禁布区（keepout zone）",
            ))
    return issues


def run_checks(netlist: Netlist, board: Optional[Board], meta: BoardMeta) -> CheckReport:
    """Run all five rules and merge their issues into one report."""
    report = CheckReport()
    report.issues.extend(rule_pin01(netlist, meta))
    report.issues.extend(rule_pin02(netlist, meta))
    report.issues.extend(rule_usb01(netlist, meta))
    report.issues.extend(rule_usb02(netlist, meta))
    report.issues.extend(rule_rf01(board, meta))
    return report
