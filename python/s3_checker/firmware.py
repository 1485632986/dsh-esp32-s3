"""Bringup firmware generation: pin extraction + minimal PlatformIO project.

Reads the schematic netlist to discover LED / button / I2C / SPI / UART
peripherals on ESP32-S3 GPIOs and generates `firmware/include/board_pins.h`
plus a minimal PlatformIO project (heartbeat LED, USB CDC echo, I2C scan).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional

from .board_meta import BoardMeta
from .netlist import Netlist, normalize_pinfunction
from .rules import find_module, is_gnd_net, is_led, is_resistor, is_switch, other_net_of


@dataclass
class PinMap:
    status_led: Optional[int] = None
    boot_btn: Optional[int] = None
    i2c_sda: Optional[int] = None
    i2c_scl: Optional[int] = None
    spi_mosi: Optional[int] = None
    spi_miso: Optional[int] = None
    spi_sck: Optional[int] = None
    spi_cs: Optional[int] = None
    uart_tx: Optional[int] = None
    uart_rx: Optional[int] = None

    def to_json(self) -> Dict[str, Optional[int]]:
        return {
            "status_led": self.status_led,
            "boot_btn": self.boot_btn,
            "i2c_sda": self.i2c_sda,
            "i2c_scl": self.i2c_scl,
            "spi_mosi": self.spi_mosi,
            "spi_miso": self.spi_miso,
            "spi_sck": self.spi_sck,
            "spi_cs": self.spi_cs,
            "uart_tx": self.uart_tx,
            "uart_rx": self.uart_rx,
        }


@dataclass
class FirmwarePlan:
    pin_map: PinMap
    generated: List[str] = field(default_factory=list)
    notes: List[str] = field(default_factory=list)


def _gpio_number(pinfunction: str) -> Optional[int]:
    normalized = normalize_pinfunction(pinfunction)
    if normalized.startswith("GPIO"):
        try:
            return int(normalized[4:])
        except ValueError:
            return None
    return None


def _is_rail_name(name: str) -> bool:
    upper = (name or "").upper()
    return is_gnd_net(name) or any(tag in upper for tag in ("3V3", "3.3", "VCC", "VBUS", "5V"))


def extract_pin_map(netlist: Netlist) -> PinMap:
    """Walk the netlist for peripherals hanging off module GPIO pins."""
    pin_map = PinMap()
    module = find_module(netlist)
    if module is None:
        return pin_map

    for net in netlist.nets:
        module_nodes = [node for node in net.nodes if node.ref == module.ref]
        if not module_nodes:
            continue
        gpio = _gpio_number(module_nodes[0].pin_norm)
        if gpio is None:
            continue
        others = netlist.nodes_on(net, exclude_ref=module.ref)

        # LED through a series resistor: GPIO net -> R -> LED net. The LED's
        # far terminal must sit on a rail (GND for source drive, 3V3 for the
        # active-low sink drive) — otherwise a plain pull-up resistor whose
        # far net merely shares the rail with an unrelated LED would match.
        for node in others:
            comp = netlist.components.get(node.ref)
            if comp is not None and is_resistor(comp):
                other = other_net_of(netlist, node.ref, net)
                if other is not None and pin_map.status_led is None and any(
                    is_led(netlist.components.get(child.ref, comp))
                    and _is_rail_name((other_net_of(netlist, child.ref, other) or other).name)
                    for child in other.nodes if child.ref != node.ref
                ):
                    pin_map.status_led = gpio

        # Push button or direct test access to GND.
        for node in others:
            comp = netlist.components.get(node.ref)
            if comp is not None and is_switch(comp):
                other = other_net_of(netlist, node.ref, net)
                if other is not None and is_gnd_net(other.name):
                    pin_map.boot_btn = gpio

        # Peripheral pin functions on the far side.
        for node in others:
            comp = netlist.components.get(node.ref)
            if comp is None:
                continue
            pin_norm = node.pin_norm
            if pin_norm == "SDA":
                pin_map.i2c_sda = gpio
            elif pin_norm == "SCL":
                pin_map.i2c_scl = gpio
            elif pin_norm in {"MOSI", "COPI"}:
                pin_map.spi_mosi = gpio
            elif pin_norm in {"MISO", "CIPO"}:
                pin_map.spi_miso = gpio
            elif pin_norm in {"SCK", "SCLK", "CLK"}:
                pin_map.spi_sck = gpio
            elif pin_norm in {"CS", "NSS", "NCS"}:
                pin_map.spi_cs = gpio
            elif pin_norm in {"TXD", "TX", "TXD0", "TX0"}:
                pin_map.uart_tx = gpio
            elif pin_norm in {"RXD", "RX", "RXD0", "RX0"}:
                pin_map.uart_rx = gpio

        # Fallback: a plain header/testpoint carries no pin-function name, so
        # recognize I2C by the net label the designer gave the net (SDA/SCL).
        if pin_map.i2c_sda is None and "SDA" in net.name.upper():
            pin_map.i2c_sda = gpio
        if pin_map.i2c_scl is None and "SCL" in net.name.upper():
            pin_map.i2c_scl = gpio

    return pin_map


def render_board_pins_h(board_name: str, meta: BoardMeta, pin_map: PinMap) -> str:
    lines = [
        "#pragma once",
        "// Auto-generated by dsh-esp32-s3 s3_checker --mode firmware. Do not edit by hand.",
        f'// Board: {board_name}  Module: {meta.module_mpn}',
        "",
    ]
    defines = [
        ("PIN_STATUS_LED", pin_map.status_led, "status LED (active high, series resistor)"),
        ("PIN_BOOT_BTN", pin_map.boot_btn, "BOOT button to GND (INPUT_PULLUP)"),
        ("PIN_I2C_SDA", pin_map.i2c_sda, "I2C SDA"),
        ("PIN_I2C_SCL", pin_map.i2c_scl, "I2C SCL"),
        ("PIN_SPI_MOSI", pin_map.spi_mosi, "SPI MOSI"),
        ("PIN_SPI_MISO", pin_map.spi_miso, "SPI MISO"),
        ("PIN_SPI_SCK", pin_map.spi_sck, "SPI SCK"),
        ("PIN_SPI_CS", pin_map.spi_cs, "SPI CS"),
        ("PIN_UART_TX", pin_map.uart_tx, "UART TX"),
        ("PIN_UART_RX", pin_map.uart_rx, "UART RX"),
    ]
    for name, value, comment in defines:
        lines.append(f"#define {name} {value if value is not None else -1}  // {comment}")
    lines += ["", "// -1 means: not discovered in the schematic netlist.", ""]
    return "\n".join(lines)


def _variant_flash_mb(meta: "BoardMeta") -> int:
    """Variant naming: N<flashMB>R<psramMB>, e.g. N16R8 = 16MB flash + 8MB OPI PSRAM."""
    digits = ""
    for ch in (meta.module_variant or "").lstrip("Nn"):
        if ch.isdigit():
            digits += ch
        else:
            break
    return int(digits) if digits else 8


def render_platformio_ini(board_name: str, meta: "BoardMeta") -> str:
    flash_mb = _variant_flash_mb(meta)
    lines = [
        "; Auto-generated by dsh-esp32-s3 s3_checker --mode firmware.",
        "; platform pinned to espressif32@6.12.0: bare 'espressif32' resolves to 9.0.0,",
        "; whose 933MB toolchain-riscv32-esp download often breaks on constrained",
        "; networks. Upgrade the pin when the network can fetch it.",
        "[env:esp32-s3-bringup]",
        "platform = espressif32@6.12.0",
        "board = esp32-s3-devkitc-1",
        "framework = arduino",
        f"board_build.flash_size = {flash_mb}MB",
        # elf2image reads upload.flash_size (builder/main.py), not build.flash_size.
        f"board_upload.flash_size = {flash_mb}MB",
        f"board_upload.maximum_size = {flash_mb * 1024 * 1024}",
    ]
    if meta.octal_psram:
        lines += [
            "board_build.flash_mode = qio",
            "board_build.psram_type = opi",
            "board_build.arduino.memory_type = qio_opi",
            "; The builder normalizes elf2image --flash-mode qio/qout to dio; this",
            "; post script re-packs the image header with the module's real parameters.",
            "extra_scripts = post:scripts/fix_image_header.py",
        ]
    build_flags = ["-DARDUINO_USB_CDC_ON_BOOT=1", f"-DBOARD_NAME=\\\"{board_name}\\\""]
    if meta.octal_psram:
        build_flags.append("-DBOARD_HAS_PSRAM")
    lines += [
        "monitor_speed = 115200",
        f"build_flags = {' '.join(build_flags)}",
    ]
    return "\n".join(lines) + "\n"


def render_image_header_script(meta: "BoardMeta") -> str:
    """PlatformIO extra_script that re-packs the app image header post-build.

    espressif32's builder passes `--flash-size` from `upload.flash_size` and
    normalizes `--flash-mode` qio/qout to dio (builder/main.py
    `_get_board_flash_mode`), so the header written at build time understates
    the module's real flash. This script re-runs esptool elf2image with the
    exact module parameters once the build produced the ELF.
    """
    flash_mb = _variant_flash_mb(meta)
    return f'''"""Post-build: re-pack the image header ({flash_mb}MB flash / QIO) — generated by
dsh-esp32-s3 s3_checker --mode firmware. Do not edit by hand."""
Import("env")

import subprocess

FLASH_MODE = "qio"
FLASH_SIZE = "{flash_mb}MB"


def _repack_image_header(source, target, env):
    cmd = [
        env.subst("$PYTHONEXE"),
        env.subst("$OBJCOPY"),
        "--chip", env.subst("$BOARD_MCU"),
        "elf2image",
        "--flash_mode", FLASH_MODE,
        "--flash_freq", "80m",
        "--flash_size", FLASH_SIZE,
        "-o", env.subst("$BUILD_DIR/${{PROGNAME}}.bin"),
        env.subst("$BUILD_DIR/${{PROGNAME}}.elf"),
    ]
    subprocess.check_call(cmd)


env.AddPostAction("$BUILD_DIR/${{PROGNAME}}.bin", _repack_image_header)
'''


def render_main_cpp(pin_map: PinMap) -> str:
    led = pin_map.status_led if pin_map.status_led is not None else -1
    btn = pin_map.boot_btn if pin_map.boot_btn is not None else -1
    sda = pin_map.i2c_sda if pin_map.i2c_sda is not None else -1
    scl = pin_map.i2c_scl if pin_map.i2c_scl is not None else -1
    return f"""// Auto-generated by dsh-esp32-s3 s3_checker --mode firmware.
// Bringup: heartbeat LED + USB CDC serial echo + I2C bus scan.
#include <Arduino.h>
#include <Wire.h>
#include "board_pins.h"

static uint32_t lastBlink = 0;
static uint32_t lastScan = 0;
static bool ledOn = false;

static void scanI2C() {{
  Serial.println("[i2c] scanning...");
  uint8_t found = 0;
  for (uint8_t addr = 0x08; addr < 0x78; addr++) {{
    Wire.beginTransmission(addr);
    if (Wire.endTransmission() == 0) {{
      Serial.printf("[i2c] device at 0x%02X\\n", addr);
      found++;
    }}
  }}
  if (found == 0) Serial.println("[i2c] no devices found");
}}

void setup() {{
  Serial.begin(115200);
#if PIN_STATUS_LED >= 0
  pinMode(PIN_STATUS_LED, OUTPUT);
  digitalWrite(PIN_STATUS_LED, LOW);
#endif
#if PIN_BOOT_BTN >= 0
  pinMode(PIN_BOOT_BTN, INPUT_PULLUP);
#endif
#if PIN_I2C_SDA >= 0 && PIN_I2C_SCL >= 0
  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
#endif
  Serial.println("[boot] ESP32-S3 bringup firmware ready");
}}

void loop() {{
  uint32_t now = millis();
  if (now - lastBlink >= 500) {{
    lastBlink = now;
    ledOn = !ledOn;
#if PIN_STATUS_LED >= 0
    digitalWrite(PIN_STATUS_LED, ledOn ? HIGH : LOW);
#endif
  }}
  while (Serial.available()) {{
    Serial.write(Serial.read());  // USB CDC echo
  }}
  if (now - lastScan >= 5000) {{
    lastScan = now;
#if PIN_I2C_SDA >= 0 && PIN_I2C_SCL >= 0
    scanI2C();
#endif
  }}
}}
"""


def generate_firmware(project_dir: Path, netlist: Netlist, meta: BoardMeta) -> FirmwarePlan:
    """Write `<project>/firmware/` (board_pins.h + minimal PlatformIO project)."""
    pin_map = extract_pin_map(netlist)
    firmware_dir = project_dir / "firmware"
    include_dir = firmware_dir / "include"
    src_dir = firmware_dir / "src"
    scripts_dir = firmware_dir / "scripts"
    include_dir.mkdir(parents=True, exist_ok=True)
    src_dir.mkdir(parents=True, exist_ok=True)
    scripts_dir.mkdir(parents=True, exist_ok=True)

    files = {
        firmware_dir / "platformio.ini": render_platformio_ini(meta.board_name, meta),
        scripts_dir / "fix_image_header.py": render_image_header_script(meta),
        include_dir / "board_pins.h": render_board_pins_h(meta.board_name, meta, pin_map),
        src_dir / "main.cpp": render_main_cpp(pin_map),
    }
    generated: List[str] = []
    for path, content in files.items():
        path.write_text(content, encoding="utf-8")
        generated.append(str(path))

    notes = [
        "生成器只读取网表并写入 <project>/firmware/，不改动其他文件。",
        "编译烧录：cd firmware && pio run -t upload（需 PlatformIO，见 /esp32s3-doctor）。",
    ]
    if pin_map.status_led is None:
        notes.append("未在网表中发现 GPIO→限流电阻→LED 链路，心跳灯引脚为 -1（board_pins.h）。")
    return FirmwarePlan(pin_map=pin_map, generated=generated, notes=notes)
