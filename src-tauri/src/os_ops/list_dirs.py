"""Single-level workspace picker, executed with isolated Python on the selected host."""
import json
import os
from pathlib import Path
import sys


def visible_path(path, home):
    if path.is_relative_to(home):
        path = path.relative_to(home)
    return all(not part.startswith(".") for part in path.parts)


def list_dirs(raw):
    home = Path.home().resolve()
    path = home if raw == "~" else (home / raw[2:] if raw.startswith("~/") else Path(raw))
    if not path.is_absolute() or not visible_path(path, home):
        raise ValueError("Choose an absolute, non-hidden directory")
    if os.name == "nt" and path.drive.startswith("\\\\"):
        raise ValueError("Network paths are unsupported")
    current = path.resolve(strict=True)
    if not visible_path(current, home):
        raise ValueError("Hidden directories are unavailable")

    dirs = []
    response_bytes = 0
    with os.scandir(current) as entries:
        for entry in entries:
            if entry.name.startswith(".") or not entry.is_dir(follow_symlinks=False):
                continue
            # Skip names that cannot round-trip through JSON/JavaScript or a single-line input.
            if not entry.name.isprintable():
                continue
            child = current / entry.name
            response_bytes += len(os.fsencode(child)) + len(os.fsencode(entry.name))
            if len(dirs) >= 8192 or response_bytes > 1024 * 1024:
                raise ValueError("Too many directories to display. Enter a more specific path.")
            dirs.append({"name": entry.name, "path": str(child), "isGit": (child / ".git").exists()})
    dirs.sort(key=lambda item: (item["name"].casefold(), item["name"]))
    return {"home": str(home), "current": str(current),
            "parent": None if current == current.parent or not visible_path(current.parent, home) else str(current.parent), "dirs": dirs}


try:
    print(json.dumps(list_dirs(sys.argv[1])))
except (OSError, RuntimeError, ValueError) as error:
    sys.exit(str(error))
