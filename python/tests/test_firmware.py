"""Bringup firmware generation tests (netlist -> board_pins.h + PlatformIO)."""

import shutil
from pathlib import Path

from s3_checker.board_meta import load_board_meta
from s3_checker.firmware import extract_pin_map, generate_firmware
from s3_checker.netlist import parse_netlist_xml

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def _load(name: str):
    project = FIXTURES / name
    return parse_netlist_xml(project / "netlist.xml"), load_board_meta(project)


def test_extract_pin_map_from_compliant_fixture():
    netlist, meta = _load("compliant")
    pin_map = extract_pin_map(netlist)
    assert pin_map.status_led == 2
    assert pin_map.boot_btn == 0
    assert pin_map.i2c_sda == 8
    assert pin_map.i2c_scl == 9
    assert pin_map.spi_mosi is None
    assert meta.module_variant == "N16R8"


def test_generate_firmware_writes_project(tmp_path: Path):
    project = tmp_path / "proj"
    shutil.copytree(FIXTURES / "compliant", project)
    netlist = parse_netlist_xml(project / "netlist.xml")
    meta = load_board_meta(project)

    plan = generate_firmware(project, netlist, meta)

    firmware_dir = project / "firmware"
    pins_h = firmware_dir / "include" / "board_pins.h"
    ini = firmware_dir / "platformio.ini"
    main_cpp = firmware_dir / "src" / "main.cpp"
    for path in (pins_h, ini, main_cpp):
        assert path.exists(), f"missing {path}"

    pins_text = pins_h.read_text(encoding="utf-8")
    assert "#define PIN_STATUS_LED 2" in pins_text
    assert "#define PIN_BOOT_BTN 0" in pins_text
    assert "#define PIN_I2C_SDA 8" in pins_text
    assert "#define PIN_I2C_SCL 9" in pins_text
    assert "#define PIN_SPI_MOSI -1" in pins_text

    ini_text = ini.read_text(encoding="utf-8")
    assert "platform = espressif32" in ini_text
    assert "framework = arduino" in ini_text

    main_text = main_cpp.read_text(encoding="utf-8")
    assert "scanI2C" in main_text
    assert "Serial.write" in main_text  # USB CDC echo

    assert plan.pin_map.to_json()["status_led"] == 2
    assert len(plan.generated) == 3


def test_generate_firmware_is_idempotent_within_project(tmp_path: Path):
    project = tmp_path / "proj"
    shutil.copytree(FIXTURES / "compliant", project)
    netlist = parse_netlist_xml(project / "netlist.xml")
    meta = load_board_meta(project)
    first = generate_firmware(project, netlist, meta)
    second = generate_firmware(project, netlist, meta)
    assert first.generated == second.generated
