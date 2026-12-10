"""Switch an existing project on the host that owns its registration."""
from copy import copy
from dataclasses import replace
import inspect
import json
from pathlib import Path
import sys
from uuid import uuid4

# python -c puts the launch directory first. Only load pmlib from its installation.
sys.path = [path for path in sys.path if path]
from pmlib.config import Config
from pmlib.context import Context
from pmlib.errors import PmError, Refused
from pmlib.events.supervisor import read_pm_turn_view
from pmlib.home import project_slug
from pmlib.manager.service import ManagerSessions
from pmlib.project.project import ProjectRegistry, project_display_name
from pmlib.store import file_lock, lock_file, project_folders, unlock_file, valid_slug, write_atomic
from pmlib.terminals.hc import HcHost, TerminalInfo


def _is_real_hc(ctx):
    return isinstance(ctx.hc, HcHost) and getattr(ctx.hc, "_runner", None) is None


def _seat_lock_held(path):
    if not path.exists():
        return False
    try:
        with open(path, "a+") as fh:
            lock_file(fh)
            unlock_file(fh)
    except OSError:
        return True
    return False


def _read_seat_json(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _expected_terminal(record):
    term = str(record.get("terminal") or "").strip()
    if term:
        return term
    pane = str(record.get("pane") or "").strip()
    return pane[3:] if pane.startswith("hc:") else pane


def _same_path(left, right):
    if str(left) == str(right):
        return True
    try:
        return Path(left).is_absolute() and Path(right).is_absolute() and Path(left).resolve() == Path(right).resolve()
    except OSError:
        return False


def _seat_home(home, repo, seat_files):
    patched = copy(home)
    patched.project_for = lambda path: seat_files if _same_path(path, repo) else home.project_for(path)
    return patched


def _override_project_root(git, fn):
    patched = copy(git)
    patched._project_root_fn = fn
    return patched


def _pmlib_supports_slug_rotate():
    return "slug" in inspect.signature(ManagerSessions.rotate).parameters


def resolve_seat(ctx, slug, record, repo):
    """Resolve `(seat_files, seat_data, legacy_slug)` strictly by `slug` first.

    Only falls back to a pre-upgrade legacy seat (`projects/<repo_slug>/` or
    `projects/<git_root_slug>/`) when `projects/<slug>/` has neither `seat.json`
    nor a held `seat.lock`, AND the candidate's `seat.json["terminal"]` matches
    this registration's terminal (and holds `seat.lock` in real `hc` runtimes).
    Never reads or locks an enclosing parent Git repo's seat belonging to
    another terminal.
    """
    primary = ctx.home.project(slug)
    primary_data = _read_seat_json(primary.seat_state)
    if primary_data or _seat_lock_held(primary.seat_lock):
        return primary, primary_data, None

    expected_term = _expected_terminal(record)
    if not expected_term or not repo:
        return primary, {}, None

    seen = {slug}
    candidates = []
    repo_slug = project_slug(repo)
    if repo_slug and repo_slug not in seen:
        seen.add(repo_slug)
        candidates.append((repo_slug, ctx.home.project(repo_slug)))
    try:
        git_root = ctx.git.project_root(repo)
    except Exception:
        git_root = None
    if git_root:
        git_slug = project_slug(git_root)
        if git_slug and git_slug not in seen:
            seen.add(git_slug)
            candidates.append((git_slug, ctx.home.project(git_slug)))

    for cand_slug, cand_files in candidates:
        if _seat_lock_held(cand_files.seat_lock):
            cand_data = _read_seat_json(cand_files.seat_state)
            if cand_data.get("terminal") == expected_term:
                return cand_files, cand_data, cand_slug

    if not _is_real_hc(ctx):
        for cand_slug, cand_files in candidates:
            if not cand_files.seat_lock.exists():
                cand_data = _read_seat_json(cand_files.seat_state)
                if cand_data.get("terminal") == expected_term:
                    return cand_files, cand_data, cand_slug

    return primary, {}, None


def find_live_pm(ctx, sessions, slug, record, repo, seat_files, legacy_slug):
    pane = record.get("pane") or f"hc:{record.get('terminal')}"
    live = sessions.projects.find_pm(repo=slug)
    if record.get("runtime") != "hc" or (live and live.get("pane_id") == pane):
        return live
    # Anchor the lookup strictly to this registration and its resolved seat
    # (projects/<slug>/, or a verified terminal-matched legacy seat). Never fall
    # back to an enclosing parent Git root.
    lookup_ctx = ctx
    if ctx.home.project_for(repo).root != seat_files.root:
        lookup_ctx = replace(ctx, home=_seat_home(ctx.home, repo, seat_files))
    registry = ProjectRegistry(lookup_ctx, _pm_record_fn=lambda _: record)
    targets = [slug]
    if repo and repo not in targets:
        targets.append(repo)
    if legacy_slug and legacy_slug not in targets:
        targets.append(legacy_slug)
    for target in targets:
        candidate = registry.hc_pm(target)
        if candidate:
            return candidate
    return None


def force_recovery(ctx, slug, record, live, recovery):
    terminal = record.get("terminal")
    if not terminal or record.get("runtime") != "hc":
        return False
    info = ctx.hc.get_raw(terminal) or {}
    if info.get("state") != "live":
        return False
    status = TerminalInfo.from_dict(info).agent_state
    if status in ("blocked", "error", "starting", "stalled"):
        return True
    if not recovery or status not in ("", "unknown"):
        return False
    # An unreported terminal needs corroboration from its own current supervisor.
    view = read_pm_turn_view(ctx, slug, record, term_info=info, live_pm=live, revive=False)
    session = view["turn2"].get("session") or {}
    if not view["supervised"] or session.get("terminal") != terminal or session.get("epoch") != record.get("epoch", 1):
        return False
    turn = view["turn"]
    return turn.get("phase") in ("starting", "blocked", "stalled") or turn.get("health") == "stalled"


def rotate(ctx, slug, record, repo, seat_files, seat, kind, model, force):
    # rotate accepts kind through a profile. Bind its slug lookup explicitly:
    # even a same-named directory under the gateway cwd must not select a project.
    cfg = ctx.config.read()
    profile = f"dudu-app-{kind}"
    config = Config(ctx.config.path(), reader=lambda: {
        **cfg, "profiles": {**(cfg.get("profiles") or {}), profile: {"kind": kind}},
    })
    git = _override_project_root(
        ctx.git,
        lambda path: None if path == slug else ctx.git.project_root(path),
    )
    expected_term = _expected_terminal(record)
    if record.get("seat") and seat.get("terminal") and expected_term and seat["terminal"] != expected_term:
        raise Refused(f"The seat for {slug} belongs to another terminal")
    rotate_kwargs = {
        "profile": profile,
        "model": model or None,
        "force": force,
        "reason": f"PM → {kind}{' / ' + model if model else ''}",
    }
    home = ctx.home
    if _pmlib_supports_slug_rotate():
        rotate_kwargs["slug"] = slug
    elif ctx.home.project_for(repo).root != seat_files.root:
        # Pre-#664 pmlib resolves seat.json, seat.lock, and next-session.json
        # via home.project_for(repo). Keep conversation/mailbox/registration
        # keyed by slug, and point seat I/O strictly to seat_files.
        home = _seat_home(ctx.home, repo, seat_files)
    return ManagerSessions(replace(ctx, config=config, git=git, home=home)).rotate(
        slug, **rotate_kwargs,
    )


def finish_space(ctx, slug, record, pending, path):
    """Resume just the label/registration writes for a PM already started on this host."""
    terminal = pending["terminal"]
    space = pending["space_id"]
    tab = pending["tab_id"]
    labels = (ctx.hc.get_raw(terminal) or {}).get("labels") or {}
    if labels.get("herdr.space") != space or labels.get("herdr.tab") != tab:
        ctx.hc.label(terminal, f"herdr.space={space}", f"herdr.tab={tab}")
        labels = (ctx.hc.get_raw(terminal) or {}).get("labels") or {}
        if labels.get("herdr.space") != space or labels.get("herdr.tab") != tab:
            raise Refused(ctx.config.tr(
                "PM started, but Space labeling failed. Retry the same selection to attach it.",
                "PM 已启动，但 Space 标签写入失败。再次确认相同选择即可重试绑定。",
            ))
    if record.get("space_id") != space:
        try:
            ManagerSessions(ctx).set_space(slug, space, space_name=project_display_name(record) or slug)
        except (PmError, OSError) as err:
            raise Refused(ctx.config.tr("PM started, but saving the Space failed: ",
                                        "PM 已启动，但保存 Space 绑定失败：") + str(err)) from err
    path.unlink()
    return {"space_id": space, "tab_id": tab, "new_space": pending["new_space"]}


def switch(ctx, slug, kind, model, recovery, remote):
    if not valid_slug(slug) or kind not in {"claude", "codex", "agy", "pi", "gemini", "opencode"}:
        raise Refused("Invalid project or PM agent")
    sessions = ManagerSessions(ctx)
    with file_lock(ctx.home.locks / f"switch-pm-{slug}.lock", timeout=0):
        record = ctx.store.registration(slug)
        if not record or record.get("archived"):
            raise Refused(f"No active project registered as {slug}")
        folders = project_folders(record)
        repo = record.get("repo") or (folders[0]["path"] if folders else str(ctx.home.project(slug).root))
        seat_files, seat, legacy_slug = resolve_seat(ctx, slug, record, repo)
        space = record.get("space_id") or None
        defaults = ctx.config.read().get("pm") or {}
        if not model and (defaults.get("kind") or "claude") == kind:
            model = defaults.get("model") or ""

        pane = record.get("pane") or f"hc:{record.get('terminal')}"
        live = find_live_pm(ctx, sessions, slug, record, repo, seat_files, legacy_slug)
        if live and live.get("pane_id") != pane:
            raise Refused(f"The live PM does not match the registration for {slug}")

        path = ctx.home.project(slug).root / "pm-switch-space.json"
        pending = json.loads(path.read_text(encoding="utf-8")) if remote and path.exists() else None
        terminal = record.get("terminal")
        epoch = record.get("epoch")
        if pending and (pending["terminal"] != terminal or pending["epoch"] != epoch):
            pending = None
        if pending and (pending["kind"], pending["model"]) == (kind, model) and record.get("agent") == kind:
            info = ctx.hc.get_raw(terminal) or {}
            if info.get("state") == "live" and (live or (info.get("labels") or {}).get("pm") == slug):
                bound = finish_space(ctx, slug, record, pending, path)
                return {"action": "attach", "messages": [], "terminal": terminal, "attach": True,
                        "space_id": bound["space_id"], "binding": bound, "display_name": project_display_name(record) or slug}

        if live:
            result = rotate(ctx, slug, record, repo, seat_files, seat, kind, model,
                            force_recovery(ctx, slug, record, live, recovery))
            terminal = (ctx.store.registration(slug) or {}).get("terminal")
            action = "rotate"
            messages = result.lines[:-1] if result.mode in ("seat", "legacy_to_seat") else result.lines
        else:
            start_ctx = ctx
            if not _pmlib_supports_slug_rotate():
                # Pre-#664 start()/claim() climb git.project_root(work_dir) and check
                # seat_running(work_dir) via home.project_for(work_dir). Anchor both to
                # the registered folder and slug so an offline child project never
                # collides with an enclosing parent Git repo's live PM.
                start_git = _override_project_root(
                    ctx.git,
                    lambda path: str(repo) if _same_path(path, repo) else ctx.git.project_root(path),
                )
                start_home = _seat_home(ctx.home, repo, ctx.home.project(slug))
                start_ctx = replace(ctx, git=start_git, home=start_home)
            result = ManagerSessions(start_ctx).start(
                slug=slug, kind=kind, model=model or None,
                space_id=space, no_app_space=remote,
            )
            terminal = result.terminal
            action = "start"
            messages = result.stderr_lines
        bound = None
        if remote and terminal and (pending or action == "start" or terminal != record.get("terminal")):
            current = ctx.store.registration(slug) or {}
            if current.get("terminal") != terminal:
                raise Refused(f"PM terminal changed before attaching the Space for {slug}")
            if not pending or pending["terminal"] != terminal:
                labels = (ctx.hc.get_raw(terminal) or {}).get("labels") or {}
                space = current.get("space_id") or labels.get("herdr.space")
                pending = {"space_id": space.rsplit("/", 1)[-1] if space else "sp" + uuid4().hex,
                           "tab_id": labels.get("herdr.tab") or "tb" + uuid4().hex,
                           "new_space": not space}
            pending.update(terminal=terminal, epoch=current.get("epoch"), kind=kind, model=model)
            write_atomic(path, json.dumps(pending).encode("utf-8"))
            bound = finish_space(ctx, slug, current, pending, path)
        return {"action": action, "messages": messages, "terminal": terminal, "attach": bool(bound),
                "space_id": bound["space_id"] if bound else space, "binding": bound,
                "display_name": project_display_name(record) or slug}


if __name__ == "__main__":
    try:
        slug, kind, model, mode, location = sys.argv[1:]
        if mode not in ("handover", "recover") or location not in ("local", "remote"):
            raise ValueError("Invalid PM switch mode")
        print(json.dumps(switch(Context.from_env(), slug, kind, model, mode == "recover", location == "remote")))
    except (PmError, ValueError, OSError) as err:
        sys.exit(str(err))
