"""CLI contract tests: `--mode check|firmware --project <dir> --format json`."""

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

PYTHON_DIR = Path(__file__).resolve().parents[1]
FIXTURES = PYTHON_DIR / "tests" / "fixtures"


def run_cli(*args: str):
    result = subprocess.run(
        [sys.executable, "-m", "s3_checker.cli", *args],
        capture_output=True,
        text=True, encoding="utf-8",
        env={**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"},
        cwd=PYTHON_DIR, timeout=120,
    )
    payload = json.loads(result.stdout)
    return result.returncode, payload


def test_check_compliant_returns_passing_contract():
    code, payload = run_cli("--mode", "check", "--project", str(FIXTURES / "compliant"), "--format", "json")
    assert code == 0
    assert payload["passed"] is True
    assert payload["summary"] == {"fatal": 0, "warning": 0}
    assert payload["issues"] == []
    assert payload["module_variant"] == "N16R8"
    assert payload["netlist_source"].startswith("existing export")


def test_check_fault_returns_exit_3_with_issues():
    code, payload = run_cli("--mode", "check", "--project", str(FIXTURES / "fault-pin01"), "--format", "json")
    assert code == 3
    assert payload["passed"] is False
    assert payload["summary"]["fatal"] >= 1
    assert any(issue["rule_id"] == "PIN-01" for issue in payload["issues"])


def test_check_without_pcb_skips_rf_rule(tmp_path: Path):
    project = tmp_path / "proj"
    shutil.copytree(FIXTURES / "fault-pin01", project)
    (project / "board.kicad_pcb").unlink(missing_ok=True)
    code, payload = run_cli("--mode", "check", "--project", str(project), "--format", "json")
    assert code == 3
    assert payload["pcb"] is None
    assert all(issue["rule_id"] != "RF-01" for issue in payload["issues"])


def test_firmware_mode_generates_files(tmp_path: Path):
    project = tmp_path / "proj"
    shutil.copytree(FIXTURES / "compliant", project)
    code, payload = run_cli("--mode", "firmware", "--project", str(project))
    assert code == 0
    assert payload["passed"] is True
    assert payload["pin_map"]["status_led"] == 2
    assert len(payload["generated"]) == 4  # + scripts/fix_image_header.py
    assert (project / "firmware" / "include" / "board_pins.h").exists()


def test_missing_project_returns_structured_error(tmp_path: Path):
    code, payload = run_cli("--mode", "check", "--project", str(tmp_path / "does-not-exist"), "--format", "json")
    assert code == 1
    assert payload["passed"] is False
    assert "error" in payload


def test_find_kicad_cli_env_override(tmp_path: Path, monkeypatch):
    from s3_checker.netlist import find_kicad_cli

    fake = tmp_path / "fake kicad-cli.exe"
    fake.write_text("", encoding="utf-8")
    monkeypatch.setenv("KICAD_CLI", str(fake))
    assert find_kicad_cli() == str(fake)
    monkeypatch.delenv("KICAD_CLI")
    monkeypatch.setenv("PATH", str(tmp_path))
    # Not on PATH and no override -> None (platform candidates won't match a temp dir).
    assert find_kicad_cli() in (None, str(fake))


def test_cli_handles_project_paths_with_spaces(tmp_path: Path):
    project = tmp_path / "demo board (v2)"
    project.mkdir()
    shutil.copytree(FIXTURES / "compliant", project, dirs_exist_ok=True)
    code, payload = run_cli("--mode", "check", "--project", str(project), "--format", "json")
    assert code == 0
    assert payload["passed"] is True


def test_chinese_message_and_fix_hint_roundtrip_cleanly():
    """Bug 3 regression: Chinese fields must survive the subprocess pipe (no U+FFFD)."""
    expectations = {
        "fault-pin01": ("PIN-01", {"message": ["GPIO35", "octal PSRAM"], "fix_hint": ["断开", "GPIO"]}),
        "fault-usb02": ("USB-02", {"message": ["CC1", "CC2"], "fix_hint": ["5.1k", "CC1"]}),
    }
    for fixture, (rule_id, field_keywords) in expectations.items():
        code, payload = run_cli("--mode", "check", "--project", str(FIXTURES / fixture), "--format", "json")
        assert code == 3
        issue = next(item for item in payload["issues"] if item["rule_id"] == rule_id)
        for field, keywords in field_keywords.items():
            text = issue[field]
            assert "\ufffd" not in text, f"{fixture}.{field} contains replacement chars: {text!r}"
            assert any("\u4e00" <= ch <= "\u9fff" for ch in text), f"{fixture}.{field} lost its Chinese text: {text!r}"
            for keyword in keywords:
                assert keyword in text, f"{fixture}.{field} missing {keyword!r}: {text!r}"


def test_configured_netlist_path_is_used(tmp_path: Path):
    """Custom `netlist` path in esp32s3-board.json is honored over auto-discovery."""
    project = tmp_path / "proj"
    shutil.copytree(FIXTURES / "compliant", project)
    exports = project / "exports"
    exports.mkdir()
    (exports / "custom.xml").write_bytes((project / "netlist.xml").read_bytes())
    (project / "netlist.xml").unlink()
    meta = json.loads((project / "esp32s3-board.json").read_text(encoding="utf-8"))
    meta["netlist"] = "exports/custom.xml"
    (project / "esp32s3-board.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    code, payload = run_cli("--mode", "check", "--project", str(project), "--format", "json")
    assert code == 0
    assert payload["passed"] is True
    assert payload["netlist_source"] == "configured netlist exports/custom.xml"


def test_configured_netlist_missing_reports_clear_error(tmp_path: Path):
    project = tmp_path / "proj"
    shutil.copytree(FIXTURES / "compliant", project)
    meta = json.loads((project / "esp32s3-board.json").read_text(encoding="utf-8"))
    meta["netlist"] = "exports/missing.xml"
    (project / "esp32s3-board.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    code, payload = run_cli("--mode", "check", "--project", str(project), "--format", "json")
    assert code == 1
    assert payload["passed"] is False
    assert "configured netlist" in payload["error"]
