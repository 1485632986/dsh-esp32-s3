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
    assert len(plan.generated) == 4  # pins.h + platformio.ini + main.cpp + scripts/fix_image_header.py


def test_generate_firmware_is_idempotent_within_project(tmp_path: Path):
    project = tmp_path / "proj"
    shutil.copytree(FIXTURES / "compliant", project)
    netlist = parse_netlist_xml(project / "netlist.xml")
    meta = load_board_meta(project)
    first = generate_firmware(project, netlist, meta)
    second = generate_firmware(project, netlist, meta)
    assert first.generated == second.generated


def test_platformio_ini_n16r8_image_header_params(tmp_path: Path):
    """C3: the ini must drive elf2image to a 16MB/QIO image header (N16R8)."""
    project = tmp_path / "proj"
    shutil.copytree(FIXTURES / "compliant", project)
    netlist = parse_netlist_xml(project / "netlist.xml")
    meta = load_board_meta(project)
    generate_firmware(project, netlist, meta)

    ini_text = (project / "firmware" / "platformio.ini").read_text(encoding="utf-8")
    assert "platform = espressif32@6.12.0" in ini_text  # C1: pinned, no 9.0.0 933MB toolchain
    assert "board_build.flash_size = 16MB" in ini_text
    assert "board_upload.flash_size = 16MB" in ini_text  # elf2image reads upload.flash_size
    assert "board_upload.maximum_size = 16777216" in ini_text
    assert "board_build.flash_mode = qio" in ini_text
    assert "board_build.psram_type = opi" in ini_text
    assert "board_build.arduino.memory_type = qio_opi" in ini_text
    assert "extra_scripts = post:scripts/fix_image_header.py" in ini_text
    assert "-DBOARD_HAS_PSRAM" in ini_text

    script = project / "firmware" / "scripts" / "fix_image_header.py"
    script_text = script.read_text(encoding="utf-8")
    assert 'FLASH_MODE = "qio"' in script_text
    assert 'FLASH_SIZE = "16MB"' in script_text
    assert "elf2image" in script_text
    assert "AddPostAction" in script_text


def test_platformio_ini_variant_flash_size():
    """N8R2 must get 8MB; the variant string drives the header size."""
    from types import SimpleNamespace

    from s3_checker.firmware import render_platformio_ini

    meta = SimpleNamespace(module_variant="N8R2", octal_psram=True, board_name="t")
    ini = render_platformio_ini("t", meta)
    assert "board_upload.flash_size = 8MB" in ini
    assert "board_upload.maximum_size = 8388608" in ini
