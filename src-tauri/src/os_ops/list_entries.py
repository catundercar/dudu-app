"""Single-level workspace file/directory browser executed with isolated Python on the target host."""
import glob
import json
import os
from pathlib import Path
import sys

SENSITIVE_DIRS = {".git", ".ssh", ".gnupg", ".aws", ".kube", ".docker"}
MAX_ENTRIES = 2000


def is_within(target: str, root: str) -> bool:
    try:
        return os.path.commonpath([target, root]) == root
    except ValueError:
        return False


def _same_path(a: str, b: str) -> bool:
    try:
        return os.path.samefile(a, b)
    except OSError:
        return os.path.realpath(a) == os.path.realpath(b)


def _has_pms_entries(base: str) -> bool:
    pms_dir = os.path.join(base, "pms")
    return os.path.isdir(pms_dir) and bool(glob.glob(os.path.join(pms_dir, "*.json")))


def resolve_ledger_home(home: str) -> tuple[str, bool]:
    pm_home_env = (os.environ.get("PM_HOME") or "").strip()
    if pm_home_env:
        return os.path.expanduser(pm_home_env), True
    canonical = os.path.join(home, ".dudu")
    earlier = os.path.join(home, ".claude", "pm")
    if os.path.isdir(earlier):
        if not (os.path.exists(canonical) and _same_path(earlier, canonical)):
            if _has_pms_entries(earlier) or not _has_pms_entries(canonical):
                return earlier, False
    return canonical, False


def collect_allowed_roots() -> list[str]:
    home = os.path.expanduser("~")
    ledger_home, explicit_pm_home = resolve_ledger_home(home)

    roots: list[str] = []

    def add_root(cand: str) -> None:
        if not cand:
            return
        exp = os.path.expanduser(cand)
        if not os.path.exists(exp):
            return
        real = os.path.realpath(exp)
        if real and os.path.dirname(real) != real and real not in roots:
            roots.append(real)

    for sub in ("projects", "tmp", "memory", "quick"):
        add_root(os.path.join(ledger_home, sub))
    if not explicit_pm_home:
        for alt_ledger in (os.path.join(home, ".claude", "pm"), os.path.join(home, ".dudu")):
            for sub in ("projects", "tmp", "memory", "quick"):
                add_root(os.path.join(alt_ledger, sub))
    else:
        for sub in ("tmp", "quick"):
            add_root(os.path.join(home, ".dudu", sub))
    add_root(os.path.join(home, ".herdr", "worktrees"))
    add_root(os.path.join(home, ".cache", "herdr", "uploads"))

    pms_dir = os.path.join(ledger_home, "pms")
    if os.path.isdir(pms_dir):
        for pfile in glob.glob(os.path.join(pms_dir, "*.json")):
            try:
                with open(pfile, "r", encoding="utf-8") as fh:
                    data = json.load(fh)
            except Exception:
                continue
            if not isinstance(data, dict):
                continue
            folders = data.get("folders")
            if isinstance(folders, list):
                for item in folders:
                    if isinstance(item, dict):
                        p = str(item.get("path") or "").strip()
                        if p:
                            add_root(p)
                    elif isinstance(item, str) and item.strip():
                        add_root(item.strip())
            else:
                repo = str(data.get("repo") or "").strip()
                if repo:
                    add_root(repo)

    return roots


def list_entries(raw: str) -> dict:
    if not raw or "\x00" in raw:
        raise ValueError("invalid directory path")
    expanded = os.path.expanduser(raw.strip())
    if not os.path.isabs(expanded):
        raise ValueError("directory path must be absolute")
    if not os.path.exists(expanded):
        raise FileNotFoundError(f"directory not found: {raw}")

    current = os.path.realpath(expanded)
    if not os.path.isdir(current):
        raise NotADirectoryError(f"not a directory: {raw}")

    roots = collect_allowed_roots()
    if not any(is_within(current, r) for r in roots):
        raise PermissionError("access denied: path is outside allowed project workspaces and ledger directories")

    parts = [seg.lower() for seg in current.replace("\\", "/").split("/") if seg]
    if any(seg in SENSITIVE_DIRS for seg in parts):
        raise PermissionError("access denied: listing sensitive directory is not allowed")

    entries = []
    truncated = False
    with os.scandir(current) as it:
        for entry in it:
            name = entry.name
            if not name or not name.isprintable():
                continue
            if name.lower() in SENSITIVE_DIRS:
                continue
            is_symlink = entry.is_symlink()
            try:
                is_dir = False if is_symlink else entry.is_dir(follow_symlinks=False)
                size = 0 if is_dir else entry.stat(follow_symlinks=False).st_size
            except OSError:
                continue
            child = str(Path(current) / name)
            entries.append({
                "name": name,
                "path": child,
                "isDir": is_dir,
                "size": int(size),
                "isSymlink": is_symlink,
            })

    entries.sort(key=lambda item: (0 if item["isDir"] else 1, item["name"].casefold(), item["name"]))
    if len(entries) > MAX_ENTRIES:
        entries = entries[:MAX_ENTRIES]
        truncated = True

    return {
        "current": current,
        "entries": entries,
        "truncated": truncated,
    }


try:
    print(json.dumps(list_entries(sys.argv[1])))
except (OSError, RuntimeError, ValueError) as error:
    sys.exit(str(error))
