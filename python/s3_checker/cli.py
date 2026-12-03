"""CLI: `s3-checker --mode check|firmware --project <dir> --format json`.

check    -> {"passed", "summary": {"fatal","warning"}, "issues": [...]}
firmware -> {"passed", "generated": [...], "pin_map": {...}, "notes": [...]}

Exit codes: 0 ok (check: passed), 3 check ran but fatal issues found,
1 usage or runtime error (details in the JSON `error` field).
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from .board_meta import load_board_meta
from .firmware import generate_firmware
from .netlist import load_netlist
from .pcb import load_board
from .rules import run_checks


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="s3-checker", description="ESP32-S3 fatal checks + bringup firmware")
    parser.add_argument("--mode", choices=["check", "firmware"], required=True)
    parser.add_argument("--project", required=True, help="project directory containing esp32s3-board.json")
    parser.add_argument("--format", choices=["json"], default="json")
    args = parser.parse_args(argv)

    project = Path(args.project)
    try:
        if not project.is_dir():
            raise FileNotFoundError(f"project directory not found: {project}")
        meta = load_board_meta(project)
        netlist, netlist_source = load_netlist(project)

        if args.mode == "check":
            pcb_files = sorted(project.glob("*.kicad_pcb"))
            board = load_board(pcb_files[0]) if pcb_files else None
            report = run_checks(netlist, board, meta)
            payload = {
                **report.to_json(),
                "netlist_source": netlist_source,
                "pcb": str(pcb_files[0]) if pcb_files else None,
                "module_variant": meta.module_variant,
            }
            print(json.dumps(payload, ensure_ascii=False))
            return 0 if report.passed else 3

        plan = generate_firmware(project, netlist, meta)
        payload = {
            "passed": True,
            "generated": plan.generated,
            "pin_map": plan.pin_map.to_json(),
            "notes": plan.notes,
        }
        print(json.dumps(payload, ensure_ascii=False))
        return 0
    except Exception as error:  # surface as structured JSON, never a traceback
        print(json.dumps({"passed": False, "error": str(error)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
