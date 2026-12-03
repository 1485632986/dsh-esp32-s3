#!/usr/bin/env python3
"""ESP32-S3 doctor Python sidecar (read-only introspection).

Prints one JSON line describing the Python environment. It never installs,
edits, or deletes anything: no pip calls, no file writes, no network access.
The Node host runs it only when a Python interpreter was discovered.

@module dsh-esp32-s3/sidecar/doctor
"""

import json
import platform
import sys
from importlib import metadata


def package_version(name):
    """Return an installed distribution version, or None."""
    try:
        return metadata.version(name)
    except metadata.PackageNotFoundError:
        return None


def main():
    report = {
        "schema": "esp32s3-python-sidecar/1",
        "pythonVersion": platform.python_version(),
        "implementation": platform.python_implementation(),
        "executable": sys.executable,
        "system": platform.system(),
        "machine": platform.machine(),
        "packages": {
            "pip": package_version("pip"),
            "esptool": package_version("esptool"),
            "platformio": package_version("platformio"),
            "idf-component-manager": package_version("idf-component-manager"),
        },
    }
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
