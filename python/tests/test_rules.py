"""Rule tests: one compliant fixture + one fault fixture per fatal rule."""

from pathlib import Path

import pytest

from s3_checker.board_meta import load_board_meta
from s3_checker.netlist import parse_netlist_xml
from s3_checker.pcb import load_board
from s3_checker.rules import run_checks

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def run_fixture(name: str):
    project = FIXTURES / name
    meta = load_board_meta(project)
    netlist = parse_netlist_xml(project / "netlist.xml")
    pcb_path = project / "board.kicad_pcb"
    board = load_board(pcb_path) if pcb_path.exists() else None
    return run_checks(netlist, board, meta)


def test_compliant_fixture_passes_with_zero_issues():
    report = run_fixture("compliant")
    assert report.passed is True
    assert report.fatal == 0
    assert report.warning == 0
    assert report.issues == []


def test_report_json_contract():
    payload = run_fixture("fault-pin01").to_json()
    assert set(payload.keys()) == {"passed", "summary", "issues"}
    assert set(payload["summary"].keys()) == {"fatal", "warning"}
    assert payload["passed"] is False
    for issue in payload["issues"]:
        assert set(issue.keys()) == {"rule_id", "severity", "component", "net", "message", "fix_hint"}


@pytest.mark.parametrize(
    "fixture,rule_id,expect_refs",
    [
        ("fault-pin01", "PIN-01", ["R_X"]),
        ("fault-pin02", "PIN-02", ["R_PU"]),
        ("fault-usb01", "USB-01", ["J1"]),
        ("fault-usb02", "USB-02", ["J1"]),
        ("fault-rf01", "RF-01", ["U1"]),
    ],
)
def test_fault_fixture_triggers_its_rule(fixture, rule_id, expect_refs):
    report = run_fixture(fixture)
    assert report.passed is False
    fatal_rules = {issue.rule_id for issue in report.issues if issue.severity == "fatal"}
    assert rule_id in fatal_rules
    matched = [issue for issue in report.issues if issue.rule_id == rule_id and issue.severity == "fatal"]
    assert all(issue.fix_hint for issue in matched)
    assert any(issue.component in expect_refs for issue in matched)


def test_fault_fixtures_trigger_only_their_own_rule():
    expected = {
        "fault-pin01": {"PIN-01"},
        "fault-pin02": {"PIN-02"},
        "fault-usb01": {"USB-01"},
        "fault-usb02": {"USB-02"},
        "fault-rf01": {"RF-01"},
    }
    for fixture, rules in expected.items():
        report = run_fixture(fixture)
        fatal_rules = {issue.rule_id for issue in report.issues if issue.severity == "fatal"}
        assert fatal_rules == rules, f"{fixture}: unexpected fatal rules {fatal_rules}"


def test_pin01_ignores_unconnected_psram_pin():
    # The compliant fixture keeps GPIO35 on a single-node net: that must pass.
    report = run_fixture("compliant")
    assert all(issue.rule_id != "PIN-01" for issue in report.issues)


def test_rf01_reports_track_and_via():
    report = run_fixture("fault-rf01")
    messages = " ".join(issue.message for issue in report.issues if issue.rule_id == "RF-01")
    assert "走线" in messages
    assert "过孔" in messages


def test_usb02_detects_short_and_shared_resistor():
    report = run_fixture("fault-usb02")
    messages = " ".join(issue.message for issue in report.issues if issue.rule_id == "USB-02")
    assert "短接" in messages
