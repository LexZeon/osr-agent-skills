"""Launch Motion Lab or forward a command to the installed skill."""

from pathlib import Path
import runpy
import sys


if __name__ == "__main__":
    source = Path(__file__).resolve().parent / "skills" / "osr-motion-lab" / "src"
    if not (source / "lab.py").is_file():
        sys.exit("Extract the complete repository before running start.py.")
    sys.path.insert(0, str(source))
    runpy.run_path(str(source / "lab.py"), run_name="__main__")
