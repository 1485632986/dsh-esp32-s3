"""ESP32-S3-specific fatal design checks and bringup firmware generation.

Generic ERC/DRC belongs to the dsh-kicad base plugin; this package implements
only the ESP32-S3-specific rules (PIN-01/PIN-02/USB-01/USB-02/RF-01) and the
bringup firmware generator. Fully offline, stdlib only.
"""

__version__ = "0.1.0"
