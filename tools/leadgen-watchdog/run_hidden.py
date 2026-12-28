"""Hidden launcher for the leadgen watchdog.

Run by Windows Task Scheduler through pythonw.exe (GUI subsystem, no console
window). Starts `node watchdog.mjs --once` with CREATE_NO_WINDOW so neither the
launcher nor the node child can flash a console window.
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
NODE = shutil.which("node") or r"C:\Program Files\nodejs\node.exe"
CREATE_NO_WINDOW = 0x08000000


def main() -> int:
    node = NODE
    if not os.path.isfile(node):
        return 1
    script = HERE / "watchdog.mjs"
    if not script.is_file():
        return 1
    flags = CREATE_NO_WINDOW if os.name == "nt" else 0
    try:
        subprocess.Popen(
            [node, str(script), "--once"],
            cwd=str(HERE),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=flags,
            close_fds=True,
        )
    except OSError:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
