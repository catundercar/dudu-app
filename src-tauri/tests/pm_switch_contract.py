"""Exercise the app adapter against the exact pmlib shipped in the app."""
import contextlib
import json
import os
from pathlib import Path
import runpy
import sys
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

REPO = Path(__file__).resolve().parents[2]


class _HeldLock:
    def __init__(self, path: Path):
        from pmlib.store import lock_file
        path.parent.mkdir(parents=True, exist_ok=True)
        self.fh = open(path, "a+")
        lock_file(self.fh)

    def close(self):
        from pmlib.store import unlock_file
        if self.fh and not self.fh.closed:
            with contextlib.suppress(OSError):
                unlock_file(self.fh)
            self.fh.close()


class PmSwitchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        override = os.environ.get("PMLIB_TEST_SRC", "").strip()
        if override:
            sys.path.insert(0, override)
            return
        runtime = tempfile.TemporaryDirectory()
        cls.addClassCleanup(runtime.cleanup)
        subprocess.run(["tar", "-xzf", str(REPO / "scripts/vendor/pmlib-src.tar.gz"),
                        "-C", runtime.name], check=True)
        sys.path.insert(0, str(Path(runtime.name) / "src"))

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        ctx_env = {"PM_HOME": str(self.root / "ledger"), "HOME": str(self.root)}
        env = patch.dict(os.environ, ctx_env)
        env.start()
        self.addCleanup(env.stop)
        self.switch = runpy.run_path(str(REPO / "src-tauri/src/pmlib_bridge/switch_pm.py"))["switch"]
        from pmlib.context import Context
        from pmlib.terminals.hc import TerminalInfo

        self.ctx = Context.from_env(env=ctx_env, after_save=(), seat_alive=lambda *_: True)
        self.ctx.tui = Mock()
        self.ctx.tui.agents.return_value = []
        self.ctx.hc = Mock()
        self.ctx.procs.spawn_pm = Mock(return_value=Mock(pid=4321))
        self.repo = self.root / "xorion"
        self.repo.mkdir()
        self.info = {"address": "t7", "state": "live", "status": {"state": "blocked"},
                     "labels": {"pm": "orion", "pm.seat": "1"}, "argv": ["claude"]}
        self.ctx.hc.get.side_effect = lambda _: TerminalInfo.from_dict(self.info)
        self.ctx.hc.get_raw.side_effect = lambda _: self.info
        self.ctx.store.change_registration("orion", lambda _: {
            "slug": "orion", "name": "pm-orion", "repo": str(self.repo), "pane": "hc:t7",
            "runtime": "hc", "agent": "claude", "terminal": "t7", "seat": True, "space_id": "sp1",
        })
        self.ctx.home.config.write_text('{"profiles":{}}')

    def _write_slug_seat(self, slug: str, data: dict) -> Path:
        path = self.ctx.home.project(slug).ensure() / "seat.json"
        path.write_text(json.dumps(data), encoding="utf-8")
        return path

    def _hold_slug_lock(self, slug: str) -> _HeldLock:
        lock = _HeldLock(self.ctx.home.project(slug).seat_lock)
        self.addCleanup(lock.close)
        return lock

    def _clear_pending_rotation(self, slug: str) -> None:
        files = self.ctx.home.project(slug)
        files.next_session.unlink(missing_ok=True)
        (files.root / "rotation-pending.json").unlink(missing_ok=True)

    def test_cross_agent_in_place_with_empty_profiles(self):
        self._write_slug_seat("orion", {"agent_pid": 1234, "terminal": "t7"})
        for status, kind, model, forced in [
            ("blocked", "codex", "gpt-5-codex", True),
            ("working", "agy", "neon", False),
        ]:
            self._clear_pending_rotation("orion")
            self.info["status"]["state"] = status
            self.ctx.procs.spawn_pm.reset_mock()
            res = self.switch(self.ctx, "orion", kind, model, False, True)
            self.assertEqual((res["action"], res["terminal"], res["attach"]), ("rotate", "t7", False))
            spec = json.loads(self.ctx.home.project("orion").next_session.read_text())
            self.assertEqual(spec["kind"], kind)
            self.assertIn(model, spec["argv"])
            calls = [c.args[0] for c in self.ctx.procs.spawn_pm.call_args_list if c.args[0][0] == "end-session"]
            self.assertEqual(len(calls), 1)
            self.assertEqual("--force" in calls[0], forced)
            self.assertIn("1234", calls[0])
            self.assertEqual(self.ctx.home.config.read_text(), '{"profiles":{}}')

    def end_session_args(self):
        calls = [call.args[0] for call in self.ctx.procs.spawn_pm.call_args_list if call.args[0][0] == "end-session"]
        self.assertEqual(len(calls), 1)
        return calls[0]

    def test_recovery_request_cannot_force_a_working_session(self):
        # The UI and the initial project lookup still say blocked. A fresh
        # terminal read just before rotation already reports a working agent.
        self._write_slug_seat("orion", {"agent_pid": 1234, "terminal": "t7"})
        self.ctx.hc.get_raw.side_effect = lambda _: {**self.info, "status": {"state": "working"}}
        self.switch(self.ctx, "orion", "agy", "neon", True, False)
        self.assertNotIn("--force", self.end_session_args())

    def test_host_starting_session_can_be_replaced(self):
        self._write_slug_seat("orion", {"agent_pid": 1234, "terminal": "t7"})
        self.info["status"]["state"] = "starting"
        self.switch(self.ctx, "orion", "agy", "neon", True, False)
        self.assertIn("--force", self.end_session_args())

    def test_unknown_terminal_requires_a_current_supervised_stall(self):
        self._write_slug_seat("orion", {"agent_pid": 1234, "terminal": "t7"})
        self.info["status"]["state"] = "unknown"
        for supervised, epoch_offset, forced in [(False, 0, False), (True, -1, False), (True, 0, True)]:
            self._clear_pending_rotation("orion")
            epoch = self.ctx.store.registration("orion").get("epoch", 1)
            view = {"supervised": supervised, "turn": {"phase": "stalled"},
                    "turn2": {"session": {"terminal": "t7", "epoch": epoch + epoch_offset}}}
            self.ctx.procs.spawn_pm.reset_mock()
            with patch.dict(self.switch.__globals__, read_pm_turn_view=Mock(return_value=view)):
                self.switch(self.ctx, "orion", "agy", "neon", True, False)
            self.assertEqual("--force" in self.end_session_args(), forced)

    def test_rotate_uses_the_same_host_default_as_start(self):
        self._write_slug_seat("orion", {"agent_pid": 1234, "terminal": "t7"})
        self.ctx.home.config.write_text('{"pm":{"kind":"codex","model":"host-custom"}}')
        self.switch(self.ctx, "orion", "codex", "", False, False)
        argv = json.loads(self.ctx.home.project("orion").next_session.read_text())["argv"]
        self.assertEqual(argv[argv.index("-m") + 1], "host-custom")
        self.assertFalse(self.ctx.home.project_for(self.repo).next_session.exists())

    def test_subfolder_switch_uses_registered_pm_and_legacy_git_root_seat(self):
        subprocess.run(["git", "init", "-q", self.repo], check=True)
        subdir = self.repo / "subdir"
        subdir.mkdir()
        self.ctx.store.change_registration("orion", lambda prev: {**prev, "repo": str(subdir)})
        # Pre-#664 live seat: actively holds projects/xorion/seat.lock with terminal=t7.
        self._hold_slug_lock("xorion")
        self._write_slug_seat("xorion", {"terminal": "t7", "agent_pid": 1234})
        res = self.switch(self.ctx, "orion", "codex", "custom", False, False)
        self.assertEqual((res["action"], res["terminal"]), ("rotate", "t7"))
        self.assertIn("1234", self.end_session_args())
        self.assertTrue(self.ctx.home.project("xorion").next_session.is_file())
        self.assertFalse(self.ctx.home.project_for(subdir).next_session.exists())
        self.assertTrue((self.ctx.home.project("orion").root / "handover.md").is_file())
        self.ctx.hc.run.assert_not_called()

    def test_subfolder_switch_does_not_collide_with_parent_git_root_seat(self):
        from pmlib.terminals.hc import TerminalInfo
        subprocess.run(["git", "init", "-q", self.repo], check=True)
        subdir = self.repo / "child-proj"
        subdir.mkdir()
        parent_info = {"address": "t1", "state": "live", "status": {"state": "idle"},
                       "labels": {"pm": "xorion", "pm.seat": "1"}, "argv": ["claude"]}
        child_info = {"address": "t7", "state": "live", "status": {"state": "blocked"},
                      "labels": {"pm": "orion", "pm.seat": "1"}, "argv": ["claude"]}
        terminals = {"t1": parent_info, "t7": child_info}
        self.ctx.hc.get.side_effect = lambda t: TerminalInfo.from_dict(terminals[t]) if t in terminals else None
        self.ctx.hc.get_raw.side_effect = lambda t: terminals.get(t)

        # Move orion to subdir first so FileStore does not match xorion to orion's old repo.
        self.ctx.store.change_registration("orion", lambda prev: {
            **prev, "repo": str(subdir),
            "folders": [{"path": str(subdir), "alias": "child-proj", "git": False}],
        })
        self.ctx.store.change_registration("xorion", lambda _: {
            "slug": "xorion", "name": "pm-xorion", "repo": str(self.repo), "pane": "hc:t1",
            "runtime": "hc", "agent": "claude", "terminal": "t1", "seat": True, "space_id": "sp0",
        })

        # Both parent and child hold live seats simultaneously under their own slugs.
        self._hold_slug_lock("xorion")
        self._write_slug_seat("xorion", {"terminal": "t1", "agent_pid": 1111})
        self._hold_slug_lock("orion")
        self._write_slug_seat("orion", {"terminal": "t7", "agent_pid": 2222})

        res = self.switch(self.ctx, "orion", "codex", "custom", False, False)
        self.assertEqual((res["action"], res["terminal"]), ("rotate", "t7"))
        end_args = self.end_session_args()
        self.assertIn("2222", end_args)
        self.assertNotIn("1111", end_args)
        self.assertTrue(self.ctx.home.project("orion").next_session.is_file())
        self.assertFalse(self.ctx.home.project("xorion").next_session.exists())
        self.assertFalse(self.ctx.home.project("child-proj").next_session.exists())
        self.assertEqual(
            json.loads(self.ctx.home.project("xorion").seat_state.read_text()),
            {"terminal": "t1", "agent_pid": 1111},
        )
        self.ctx.hc.run.assert_not_called()

    def test_subfolder_without_own_seat_never_reads_parent_git_root_seat(self):
        from pmlib.errors import Refused
        subprocess.run(["git", "init", "-q", self.repo], check=True)
        subdir = self.repo / "subdir"
        subdir.mkdir()
        self.ctx.store.change_registration("orion", lambda prev: {**prev, "repo": str(subdir)})
        self.ctx.store.change_registration("xorion", lambda _: {
            "slug": "xorion", "name": "pm-xorion", "repo": str(self.repo), "pane": "hc:t1",
            "runtime": "hc", "agent": "claude", "terminal": "t1", "seat": True, "space_id": "sp0",
        })
        self._hold_slug_lock("xorion")
        self._write_slug_seat("xorion", {"terminal": "t1", "agent_pid": 1111})

        # Must NEVER fail with "belongs to another terminal" from parent's seat.json.
        try:
            res = self.switch(self.ctx, "orion", "codex", "custom", False, False)
        except Refused as err:
            self.assertNotIn("belongs to another terminal", str(err))
            self.assertEqual(str(err), "active_seat_unverified")
        else:
            self.assertEqual((res["action"], res["terminal"]), ("rotate", "t7"))
            self.assertTrue(self.ctx.home.project("orion").next_session.is_file())
        self.assertFalse(self.ctx.home.project("xorion").next_session.exists())

    def test_same_slug_seat_belonging_to_another_terminal_is_refused(self):
        from pmlib.errors import Refused
        self._write_slug_seat("orion", {"terminal": "t99", "agent_pid": 9999})
        with self.assertRaisesRegex(Refused, "belongs to another terminal"):
            self.switch(self.ctx, "orion", "codex", "custom", False, False)
        self.assertFalse(self.ctx.home.project("orion").next_session.exists())

    def test_stale_unlocked_legacy_seat_does_not_redirect_from_slug(self):
        from pmlib.errors import Refused
        subprocess.run(["git", "init", "-q", self.repo], check=True)
        subdir = self.repo / "subdir"
        subdir.mkdir()
        self.ctx.store.change_registration("orion", lambda prev: {**prev, "repo": str(subdir)})
        # Stale legacy seat: lock file exists on disk (not held) and seat.json has t7.
        self.ctx.home.project("xorion").ensure()
        self.ctx.home.project("xorion").seat_lock.touch()
        self._write_slug_seat("xorion", {"terminal": "t7", "agent_pid": 1234})

        try:
            self.switch(self.ctx, "orion", "codex", "custom", False, False)
        except Refused as err:
            self.assertEqual(str(err), "active_seat_unverified")
        else:
            self.assertTrue(self.ctx.home.project("orion").next_session.is_file())
        self.assertFalse(self.ctx.home.project("xorion").next_session.exists())

    def test_offline_subfolder_restarts_without_colliding_with_live_parent_pm(self):
        from pmlib.terminals.hc import TerminalInfo
        subprocess.run(["git", "init", "-q", self.repo], check=True)
        subdir = self.repo / "subdir"
        subdir.mkdir()
        parent_info = {"address": "t1", "state": "live", "status": {"state": "idle"},
                       "labels": {"pm": "xorion", "pm.seat": "1"}, "argv": ["claude"]}
        new_info = {"address": "t8", "state": "live", "labels": {}, "status": {"state": "working"}}
        terminals = {"t1": parent_info, "t8": new_info}
        self.ctx.hc.get.side_effect = lambda t: TerminalInfo.from_dict(terminals[t]) if t in terminals else None
        self.ctx.hc.get_raw.side_effect = lambda t: terminals.get(t)
        self.ctx.hc.run.return_value = {"address": "t8"}

        def label(term, *pairs):
            terminals[term]["labels"].update(pair.split("=", 1) for pair in pairs)
            return terminals[term]

        self.ctx.hc.label.side_effect = label

        self.ctx.store.change_registration("orion", lambda prev: {
            **prev, "repo": str(subdir),
            "folders": [{"path": str(subdir), "alias": "subdir", "git": False}],
        })
        self.ctx.store.change_registration("xorion", lambda _: {
            "slug": "xorion", "name": "pm-xorion", "repo": str(self.repo), "pane": "hc:t1",
            "runtime": "hc", "agent": "claude", "terminal": "t1", "seat": True, "space_id": "sp0",
        })
        self._hold_slug_lock("xorion")
        self._write_slug_seat("xorion", {"terminal": "t1", "agent_pid": 1111})

        res = self.switch(self.ctx, "orion", "codex", "custom", True, True)
        self.assertEqual((res["action"], res["terminal"], res["space_id"]), ("start", "t8", "sp1"))
        self.assertEqual(Path(self.ctx.hc.run.call_args.kwargs["cwd"]).resolve(), subdir.resolve())
        self.assertEqual(self.ctx.store.registration("orion")["terminal"], "t8")
        self.assertEqual(self.ctx.store.registration("xorion")["terminal"], "t1")

    def test_dead_child_seat_is_not_masked_by_live_parent_git_root_lock(self):
        from pmlib.manager.seat import seat_running
        from pmlib.terminals.hc import TerminalInfo
        subprocess.run(["git", "init", "-q", self.repo], check=True)
        subdir = self.repo / "subdir"
        subdir.mkdir()
        parent_info = {"address": "t1", "state": "live", "status": {"state": "idle"},
                       "labels": {"pm": "xorion", "pm.seat": "1"}, "argv": ["claude"]}
        child_shell = {"address": "t7", "state": "live", "status": {"state": "idle"},
                       "labels": {"pm": "orion", "pm.seat": "1"}, "argv": ["zsh"]}
        new_info = {"address": "t8", "state": "live", "labels": {}, "status": {"state": "working"}}
        terminals = {"t1": parent_info, "t7": child_shell, "t8": new_info}
        self.ctx.hc.get.side_effect = lambda t: TerminalInfo.from_dict(terminals[t]) if t in terminals else None
        self.ctx.hc.get_raw.side_effect = lambda t: terminals.get(t)
        self.ctx.hc.run.return_value = {"address": "t8"}
        self.ctx.hc.bootstrap_shell_exec.return_value = None
        self.ctx.hc.label.side_effect = lambda t, *pairs: (
            terminals[t]["labels"].update(pair.split("=", 1) for pair in pairs) or terminals[t]
        )
        # Use real seat_running lock detection rather than the always-alive test stub.
        self.ctx.seat_alive = lambda repo, rec, term=None: seat_running(repo, ctx=self.ctx)

        self.ctx.store.change_registration("orion", lambda prev: {
            **prev, "repo": str(subdir),
            "folders": [{"path": str(subdir), "alias": "subdir", "git": False}],
        })
        self.ctx.store.change_registration("xorion", lambda _: {
            "slug": "xorion", "name": "pm-xorion", "repo": str(self.repo), "pane": "hc:t1",
            "runtime": "hc", "agent": "claude", "terminal": "t1", "seat": True, "space_id": "sp0",
        })
        # Parent seat lock is held; child seat lock is NOT held.
        self._hold_slug_lock("xorion")
        self._write_slug_seat("xorion", {"terminal": "t1", "agent_pid": 1111})

        res = self.switch(self.ctx, "orion", "codex", "custom", True, True)
        self.assertEqual((res["action"], res["terminal"]), ("start", "t8"))
        self.assertFalse(self.ctx.home.project("xorion").next_session.exists())
        self.assertEqual(self.ctx.store.registration("xorion")["terminal"], "t1")

    def offline_terminal(self):
        from pmlib.terminals.hc import TerminalInfo
        info = {"address": "t8", "state": "live", "labels": {}, "status": {"state": "working"}}
        self.ctx.hc.get.side_effect = lambda term: TerminalInfo.from_dict(info) if term == "t8" else None
        self.ctx.hc.get_raw.side_effect = lambda term: info if term == "t8" else None
        self.ctx.hc.run.return_value = {"address": "t8"}
        def label(term, *pairs):
            self.assertEqual(term, "t8")
            info["labels"].update(pair.split("=", 1) for pair in pairs)
            return info
        self.ctx.hc.label.side_effect = label
        return info

    def test_offline_restarts_existing_slug_and_reuses_space(self):
        info = self.offline_terminal()
        self.ctx.home.config.write_text(json.dumps({"pm": {"kind": "codex", "model": "host-default"}}))

        res = self.switch(self.ctx, "orion", "codex", "", True, True)

        self.ctx.hc.run.assert_called_once()
        launch = self.ctx.hc.run.call_args
        self.assertEqual(Path(launch.kwargs["cwd"]).resolve(), self.repo.resolve())
        seat = launch.args[0]
        agent = seat[seat.index("--") + 1:]
        self.assertEqual(agent[0], "codex")
        self.assertEqual(agent[agent.index("-m") + 1], "host-default")
        record = self.ctx.store.registration("orion")
        self.assertEqual((record["agent"], record["terminal"], record["space_id"]), ("codex", "t8", "sp1"))
        self.assertEqual((res["action"], res["terminal"], res["space_id"], res["attach"]), ("start", "t8", "sp1", True))
        self.assertEqual(info["labels"]["herdr.space"], "sp1")
        self.assertEqual(info["labels"]["herdr.tab"], res["binding"]["tab_id"])

    def test_retry_after_space_label_failure_only_binds_new_terminal(self):
        from pmlib.errors import Refused
        info = self.offline_terminal()
        label = self.ctx.hc.label.side_effect
        self.ctx.hc.label.side_effect = lambda t, *kv: None if kv[0].startswith("herdr.space=") else label(t, *kv)
        with self.assertRaisesRegex(Refused, "Space"):
            self.switch(self.ctx, "orion", "codex", "custom", True, True)

        self.ctx.hc.label.side_effect = label
        self.ctx.procs.spawn_pm.reset_mock()
        retry = self.switch(self.ctx, "orion", "codex", "custom", True, True)
        self.assertEqual((retry["action"], retry["terminal"], info["labels"]["herdr.space"]), ("attach", "t8", "sp1"))
        self.ctx.hc.run.assert_called_once()
        self.ctx.procs.spawn_pm.assert_not_called()
        self.assertFalse(self.ctx.home.project("orion").next_session.exists())

    def test_retry_after_space_registration_failure_keeps_both_labels(self):
        from pmlib.errors import Refused
        from pmlib.manager.service import ManagerSessions
        self.ctx.store.change_registration("orion", lambda prev: {**prev, "space_id": ""})
        info = self.offline_terminal()
        with patch.object(ManagerSessions, "set_space", side_effect=Refused("write failed")):
            with self.assertRaisesRegex(Refused, "write failed"):
                self.switch(self.ctx, "orion", "codex", "custom", True, True)
        ids = dict(info["labels"])
        self.ctx.hc.label.reset_mock()
        self.ctx.procs.spawn_pm.reset_mock()
        retry = self.switch(self.ctx, "orion", "codex", "custom", False, True)
        self.assertEqual(retry["action"], "attach")
        self.assertEqual(self.ctx.store.registration("orion")["space_id"], ids["herdr.space"])
        self.assertEqual(info["labels"], ids)
        self.ctx.hc.label.assert_not_called()
        self.ctx.hc.run.assert_called_once()
        self.ctx.procs.spawn_pm.assert_not_called()


if __name__ == "__main__":
    unittest.main()
