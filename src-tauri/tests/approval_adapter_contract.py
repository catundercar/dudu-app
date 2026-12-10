"""Contract tests for `src-tauri/src/pmlib_bridge/approvals.py` in isolated temp environments."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[2]
ADAPTER = REPO / "src-tauri/src/pmlib_bridge/approvals.py"


def _has_approvals(root: Path) -> bool:
    return (
        (root / "pmlib" / "commands" / "approvals.py").is_file()
        and (root / "pmlib" / "project" / "approvals.py").is_file()
    )


def _resolve_pmlib_src() -> str | None:
    """Locate a P3 approvals-capable pmlib source tree without touching ~/.dudu."""
    override = os.environ.get("PMLIB_TEST_SRC", "").strip()
    if override:
        cand = Path(override)
        return str(cand) if _has_approvals(cand) else None

    candidates: list[Path] = [REPO.parent / "pmlib" / "src"]

    # When running inside a git worktree, also check the main repo's sibling pmlib/src.
    try:
        common_dir = subprocess.run(
            ["git", "-C", str(REPO), "rev-parse", "--git-common-dir"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        ).stdout.strip()
        if common_dir:
            main_repo = (REPO / common_dir).resolve().parent
            candidates.append(main_repo.parent / "pmlib" / "src")
    except OSError:
        pass

    home = Path.home()
    candidates.extend([
        home / ".claude" / "skills" / "pm" / "scripts",
        home / ".codex" / "skills" / "pm" / "scripts",
        home / ".gemini" / "config" / "skills" / "pm" / "scripts",
        home / ".config" / "herdr-app" / "mods" / "pm-dash" / "skill" / "scripts",
        home / ".pi" / "agent" / "skills" / "pm" / "scripts",
    ])

    for cand in candidates:
        if _has_approvals(cand):
            return str(cand)

    try:
        spec = importlib.util.find_spec("pmlib.commands.approvals")
    except ModuleNotFoundError:
        return None
    if spec and spec.origin:
        return str(Path(spec.origin).resolve().parents[2])
    return None


class ApprovalAdapterFailClosedTests(unittest.TestCase):
    """Runs deterministically in any environment with zero external pmlib dependency."""

    def _run_with_pythonpath(self, pythonpath: Path, mode: str, payload: dict) -> dict:
        env = {
            **os.environ,
            "PYTHONPATH": str(pythonpath),
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        proc = subprocess.run(
            [sys.executable, "-I", str(ADAPTER), mode, json.dumps(payload)],
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        # Note: -I ignores PYTHONPATH, so pass sys.path prepended via isolated wrapper when testing stub pmlib.
        if proc.returncode != 0 or not proc.stdout.strip():
            self.fail(f"unexpected adapter exit: rc={proc.returncode} stderr={proc.stderr!r}")
        return json.loads(proc.stdout.strip())

    def _run_against_stub_root(self, stub_root: Path, mode: str, payload: dict) -> dict:
        wrapper = (
            "import runpy, sys\n"
            f"sys.path = [{str(stub_root)!r}] + [p for p in sys.path if 'pmlib' not in p]\n"
            f"sys.argv = [{str(ADAPTER)!r}, {mode!r}, {json.dumps(payload)!r}]\n"
            f"runpy.run_path({str(ADAPTER)!r}, run_name='__main__')\n"
        )
        proc = subprocess.run(
            [sys.executable, "-S", "-I", "-c", wrapper],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        # Fallback without -S when stdlib site imports are needed, still stripping PYTHONPATH with -I.
        if proc.returncode != 0:
            proc = subprocess.run(
                [sys.executable, "-I", "-c", wrapper],
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
        self.assertEqual(proc.returncode, 0, f"stderr={proc.stderr!r} stdout={proc.stdout!r}")
        return json.loads(proc.stdout.strip())

    def test_missing_approvals_module_fails_closed_as_unsupported_runtime(self):
        with tempfile.TemporaryDirectory(prefix="dudu-approval-stale-") as td:
            root = Path(td)
            (root / "pmlib").mkdir()
            (root / "pmlib" / "__init__.py").write_text("", encoding="utf-8")
            out = self._run_against_stub_root(root, "get", {"project": "demo", "approval_id": "ap-0000000001"})
            self.assertFalse(out["ok"])
            self.assertEqual(out["error_key"], "unsupported_runtime")

    def test_old_decide_without_expect_fingerprint_fails_closed_as_unsupported_runtime(self):
        with tempfile.TemporaryDirectory(prefix="dudu-approval-old-") as td:
            root = Path(td)
            for rel in ("pmlib", "pmlib/commands", "pmlib/project"):
                (root / rel).mkdir(parents=True, exist_ok=True)
                (root / rel / "__init__.py").write_text("", encoding="utf-8")
            (root / "pmlib/commands/approvals.py").write_text("", encoding="utf-8")
            (root / "pmlib/commands/timers.py").write_text("def _wake_deliverer(ctx, slug): pass\n", encoding="utf-8")
            (root / "pmlib/context.py").write_text("class Context:\n    @classmethod\n    def from_env(cls): return cls()\n", encoding="utf-8")
            (root / "pmlib/errors.py").write_text("class PmError(Exception): pass\nclass NotFound(PmError): pass\nclass Refused(PmError): pass\n", encoding="utf-8")
            (root / "pmlib/store.py").write_text("def valid_slug(s): return bool(s)\n", encoding="utf-8")
            (root / "pmlib/project/approvals.py").write_text(
                "SECRET_TOOLS = frozenset()\n"
                "def args_text(x): return str(x)\n"
                "def parse_id(x): return x\n"
                "class Approvals:\n"
                "    def __init__(self, ctx, slug): pass\n"
                "    def decide(self, approval_id, decision, *, by='', note=''): return {}\n",
                encoding="utf-8",
            )
            out = self._run_against_stub_root(
                root,
                "decide",
                {
                    "project": "demo",
                    "approval_id": "ap-0000000001",
                    "decision": "approved",
                    "expect_fingerprint": "0" * 64,
                },
            )
            self.assertFalse(out["ok"])
            self.assertEqual(out["error_key"], "unsupported_runtime")


class ApprovalAdapterContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pmlib_src = _resolve_pmlib_src()

    def setUp(self):
        if not self.pmlib_src:
            self.skipTest("No P3 approvals-capable pmlib source available (set PMLIB_TEST_SRC)")
        self.tmp = tempfile.TemporaryDirectory(prefix="dudu-approval-contract-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.pm_home = self.root / "ledger"
        self.env = {
            **os.environ,
            "PM_HOME": str(self.pm_home),
            "HOME": str(self.root),
            "PYTHONPATH": self.pmlib_src,
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        for k in ("HC_TERMINAL_ID", "HERDR_PANE_ID"):
            self.env.pop(k, None)

        if self.pmlib_src not in sys.path:
            sys.path.insert(0, self.pmlib_src)

        from pmlib.context import Context
        from pmlib.project.approvals import Approvals

        self.ctx = Context.from_env(env=self.env)
        self.box = Approvals(self.ctx, "demo")

    def _run_adapter(self, mode: str, payload: dict) -> dict:
        proc = subprocess.run(
            [sys.executable, str(ADAPTER), mode, json.dumps(payload)],
            env=self.env,
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"stderr={proc.stderr!r} stdout={proc.stdout!r}")
        return json.loads(proc.stdout.strip())

    def test_get_and_desktop_approve_with_fingerprint_and_idempotency(self):
        rec = self.box.request(
            requester="pm",
            tool="shell",
            args="printenv | grep DEMO",
            risk="high",
            reason="a gated shell command",
            created_by="hook:test",
        )
        aid = rec["id"]
        fp = rec["fingerprint"]

        # 1. GET returns full args_display and never leaks grant fields
        got = self._run_adapter("get", {"project": "demo", "approval_id": aid})
        self.assertTrue(got["ok"])
        self.assertTrue(got["found"])
        ap = got["approval"]
        self.assertEqual(ap["id"], aid)
        self.assertEqual(ap["state"], "pending")
        self.assertEqual(ap["args_display"], "printenv | grep DEMO")
        self.assertEqual(ap["fingerprint"], fp)
        self.assertNotIn("grant_token", ap)
        self.assertNotIn("grant_hash", ap)

        # 2. Wrong fingerprint is refused and leaves request pending
        wrong = self._run_adapter("decide", {
            "project": "demo",
            "approval_id": aid,
            "decision": "approved",
            "expect_fingerprint": "0" * 64,
            "by": "dudu-app:desktop",
            "channel": "desktop",
            "note": "",
        })
        self.assertFalse(wrong["ok"])
        self.assertEqual(wrong["error_key"], "fingerprint_mismatch")
        self.assertEqual(self.box.get(aid)["state"], "pending")

        # 3. Matching fingerprint approves cleanly and records decided_by
        ok = self._run_adapter("decide", {
            "project": "demo",
            "approval_id": aid,
            "decision": "approved",
            "expect_fingerprint": fp,
            "by": "dudu-app:desktop",
            "channel": "desktop",
            "note": "verified read-only",
        })
        self.assertTrue(ok["ok"])
        self.assertTrue(ok["changed"])
        self.assertEqual(ok["approval"]["state"], "approved")
        self.assertEqual(ok["approval"]["decided_by"], "dudu-app:desktop")
        self.assertEqual(ok["approval"]["note"], "verified read-only")
        self.assertTrue(self.ctx.home.deliver_wake("demo").is_file())
        self.assertNotIn("grant_token", ok["approval"])
        self.assertNotIn("grant_hash", ok["approval"])

        # 4. Second decide reports not_pending cleanly with actual state
        again = self._run_adapter("decide", {
            "project": "demo",
            "approval_id": aid,
            "decision": "denied",
            "expect_fingerprint": fp,
            "by": "dudu-app:desktop",
            "channel": "desktop",
            "note": "",
        })
        self.assertTrue(again["ok"])
        self.assertFalse(again["changed"])
        self.assertEqual(again["error_key"], "not_pending")
        self.assertEqual(again["approval"]["state"], "approved")

    def test_gateway_blocks_secret_approve_but_allows_deny(self):
        rec = self.box.request(
            requester="pm",
            tool="secret.use",
            args={"handle": "secret://project:demo/API_KEY", "tasks": True},
            risk="critical",
            reason="needs API key",
            created_by="hook:test",
        )
        aid = rec["id"]
        fp = rec["fingerprint"]

        blocked = self._run_adapter("decide", {
            "project": "demo",
            "approval_id": aid,
            "decision": "approved",
            "expect_fingerprint": fp,
            "by": "dudu-app:device:dev-1",
            "channel": "gateway",
            "note": "",
        })
        self.assertFalse(blocked["ok"])
        self.assertEqual(blocked["error_key"], "secret_approval_forbidden")
        self.assertEqual(self.box.get(aid)["state"], "pending")

        denied = self._run_adapter("decide", {
            "project": "demo",
            "approval_id": aid,
            "decision": "denied",
            "expect_fingerprint": fp,
            "by": "dudu-app:device:dev-1",
            "channel": "gateway",
            "note": "not needed",
        })
        self.assertTrue(denied["ok"])
        self.assertTrue(denied["changed"])
        self.assertEqual(denied["approval"]["state"], "denied")
        self.assertEqual(denied["approval"]["decided_by"], "dudu-app:device:dev-1")


if __name__ == "__main__":
    unittest.main()
