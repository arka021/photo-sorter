"""
Memory saver for PCs with little RAM (4 GB): MEMORY_SAVER in .env = auto (default), on or off.
auto: on when the PC has at most SAVER_UP_TO_GB of RAM in all.

When it is on:
- classify_events.py looks at 4 photos at a time instead of 16 (CLASSIFY_BATCH overrides it);
- group_similar.py makes picture vectors 8 at a time instead of 32 (SIMILAR_BATCH overrides it);
- the guest app loads its face models at the first selfie, not at start, and lets go of them after
  GUEST_FACE_IDLE_MINUTES without a selfie (the web app's face search does the same in Go).
"""

import ctypes
import os

import paths  # noqa: F401  loads .env, so MEMORY_SAVER is known

SAVER_UP_TO_GB = 6.0


def total_ram_gb():
    """The PC's RAM in GB, 0 when it cannot be told."""
    try:
        if os.name == "nt":
            class Status(ctypes.Structure):
                _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong), ("total", ctypes.c_ulonglong),
                            ("avail", ctypes.c_ulonglong), ("total_page", ctypes.c_ulonglong),
                            ("avail_page", ctypes.c_ulonglong), ("total_virtual", ctypes.c_ulonglong),
                            ("avail_virtual", ctypes.c_ulonglong), ("avail_extended", ctypes.c_ulonglong)]

            status = Status()
            status.length = ctypes.sizeof(Status)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return status.total / 2**30
            return 0.0
        return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30
    except (OSError, ValueError, AttributeError):
        return 0.0


def on():
    setting = os.getenv("MEMORY_SAVER", "auto").strip().lower()
    if setting in ("on", "1", "true", "yes"):
        return True
    if setting in ("off", "0", "false", "no"):
        return False
    ram = total_ram_gb()
    return 0 < ram <= SAVER_UP_TO_GB


if __name__ == "__main__":
    print(f"RAM {total_ram_gb():.1f} GB, memory saver {'on' if on() else 'off'}")
