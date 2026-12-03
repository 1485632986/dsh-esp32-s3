"""Make `s3_checker` importable and keep test temp files hermetic.

Some environments (Windows Defender Controlled Folder Access, sandbox ACLs)
block individual interpreter copies from writing to the user temp directory;
`tempfile` then silently falls back to the current directory. Pin the test
temp root inside the package so runs are deterministic on every OS and
interpreter, and never pollute the repo root.
"""

import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

_TEMP_ROOT = Path(__file__).resolve().parent / ".tmp"
_TEMP_ROOT.mkdir(exist_ok=True)
os.environ["TMPDIR"] = str(_TEMP_ROOT)
os.environ["TMP"] = str(_TEMP_ROOT)
os.environ["TEMP"] = str(_TEMP_ROOT)
tempfile.tempdir = str(_TEMP_ROOT)
