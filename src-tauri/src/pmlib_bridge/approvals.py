import hmac
import inspect
import json
import re
import sys


FINGERPRINT_RE = re.compile(r"^[a-f0-9]{64}$")
HIDDEN_KEYS = ("grant_token", "grant_hash")


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def strip_hidden(rec, args_text_fn, now_ms):
    if not isinstance(rec, dict):
        return None
    out = {k: v for k, v in rec.items() if k not in HIDDEN_KEYS}
    args_canonical = str(out.get("args_canonical") or "")
    try:
        out["args_display"] = args_text_fn(args_canonical)
    except Exception:
        out["args_display"] = args_canonical
    state = str(out.get("state") or "")
    expires_ms = int(out.get("expires_ms") or 0)
    grant_expires_ms = int(out.get("grant_expires_ms") or 0)
    if state == "pending" and expires_ms > 0 and now_ms >= expires_ms:
        out["state"] = "expired"
        if not out.get("note"):
            out["note"] = "unanswered"
    elif state == "approved" and grant_expires_ms > 0 and now_ms >= grant_expires_ms:
        out["state"] = "expired"
        if not out.get("note"):
            out["note"] = "grant unused"
    return out


def main():
    if len(sys.argv) < 3:
        emit({"ok": False, "error_key": "invalid_request", "message": "expected mode and payload"})
        return

    mode = str(sys.argv[1] or "").strip()
    try:
        req = json.loads(sys.argv[2])
    except Exception as err:
        emit({"ok": False, "error_key": "invalid_request", "message": f"invalid JSON payload: {err}"})
        return

    if not isinstance(req, dict):
        emit({"ok": False, "error_key": "invalid_request", "message": "payload must be an object"})
        return

    try:
        # Importing commands.approvals is mandatory: it registers TerminalChannel
        # as the worker delivery channel so decide()->sweep() delivers to live workers.
        import pmlib.commands.approvals as _approvals_cmd  # noqa: F401
        from pmlib.commands.timers import _wake_deliverer
        from pmlib.context import Context
        from pmlib.errors import NotFound, PmError, Refused
        from pmlib.project.approvals import Approvals, SECRET_TOOLS, args_text, parse_id
        from pmlib.store import valid_slug
    except Exception as err:
        emit({
            "ok": False,
            "changed": False,
            "error_key": "unsupported_runtime",
            "message": f"pmlib approval runtime unavailable: {err}",
        })
        return

    try:
        sig = inspect.signature(Approvals.decide)
        if "expect_fingerprint" not in sig.parameters:
            emit({
                "ok": False,
                "changed": False,
                "error_key": "unsupported_runtime",
                "message": "pmlib Approvals.decide does not support expect_fingerprint",
            })
            return
    except Exception as err:
        emit({
            "ok": False,
            "changed": False,
            "error_key": "unsupported_runtime",
            "message": f"unable to inspect Approvals.decide: {err}",
        })
        return

    slug = str(req.get("project") or "").strip()
    if not valid_slug(slug):
        emit({"ok": False, "changed": False, "error_key": "invalid_request", "message": f"invalid project {slug!r}"})
        return

    try:
        approval_id = parse_id(str(req.get("approval_id") or ""))
    except PmError as err:
        emit({"ok": False, "changed": False, "error_key": "invalid_request", "message": str(err)})
        return

    ctx = Context.from_env()
    box = Approvals(ctx, slug)

    if mode == "get":
        if not box.exists():
            emit({
                "ok": True,
                "found": False,
                "error_key": "not_found",
                "message": f"no approval {approval_id} in project {slug}",
            })
            return
        rec = box.get(approval_id)
        if rec is None:
            emit({
                "ok": True,
                "found": False,
                "error_key": "not_found",
                "message": f"no approval {approval_id} in project {slug}",
            })
            return
        emit({
            "ok": True,
            "found": True,
            "approval": strip_hidden(rec, args_text, box.now_ms()),
        })
        return

    if mode != "decide":
        emit({"ok": False, "changed": False, "error_key": "invalid_request", "message": f"unknown mode {mode!r}"})
        return

    decision = str(req.get("decision") or "").strip().lower()
    if decision not in ("approved", "denied"):
        emit({"ok": False, "changed": False, "error_key": "invalid_request", "message": f"invalid decision {decision!r}"})
        return

    expect_fp = str(req.get("expect_fingerprint") or "").strip().lower()
    if not FINGERPRINT_RE.fullmatch(expect_fp):
        emit({
            "ok": False,
            "changed": False,
            "error_key": "invalid_request",
            "message": "expect_fingerprint must be a 64-character lowercase hex SHA-256 digest",
        })
        return

    by = str(req.get("by") or "").strip() or "dudu-app"
    channel = str(req.get("channel") or "").strip().lower()
    note = str(req.get("note") or "").strip()

    if not ctx.store.has_project(slug) and not box.exists():
        emit({
            "ok": False,
            "changed": False,
            "error_key": "not_found",
            "message": f"no approval {approval_id} in project {slug}",
        })
        return

    box.sweep()
    shown = box.get(approval_id)
    if shown is None:
        emit({
            "ok": False,
            "changed": False,
            "error_key": "not_found",
            "message": f"no approval {approval_id} in project {slug}",
        })
        return

    now_ms = box.now_ms()
    if shown["state"] != "pending":
        emit({
            "ok": True,
            "changed": False,
            "error_key": "not_pending",
            "approval": strip_hidden(shown, args_text, now_ms),
            "message": f"approval {shown['id']} is already {shown['state']}",
        })
        return

    if not hmac.compare_digest(str(shown.get("fingerprint") or ""), expect_fp):
        emit({
            "ok": False,
            "changed": False,
            "error_key": "fingerprint_mismatch",
            "approval": strip_hidden(shown, args_text, now_ms),
            "message": "approval fingerprint does not match the operation confirmed by the user",
        })
        return

    if channel == "gateway" and decision == "approved" and str(shown.get("tool") or "") in SECRET_TOOLS:
        emit({
            "ok": False,
            "changed": False,
            "error_key": "secret_approval_forbidden",
            "approval": strip_hidden(shown, args_text, now_ms),
            "message": "secret tool approvals cannot be approved over Gateway; approve on desktop or in a local terminal",
        })
        return

    try:
        out = box.decide(
            shown["id"],
            decision,
            by=by,
            note=note,
            expect_fingerprint=expect_fp,
        )
    except NotFound as err:
        emit({
            "ok": False,
            "changed": False,
            "error_key": "not_found",
            "message": str(err),
        })
        return
    except Refused as err:
        latest = box.get(approval_id)
        latest_safe = strip_hidden(latest, args_text, box.now_ms()) if latest else None
        err_msg = str(err)
        if latest_safe and latest_safe.get("state") != "pending":
            emit({
                "ok": True,
                "changed": False,
                "error_key": "not_pending",
                "approval": latest_safe,
                "message": err_msg,
            })
            return
        if "not the operation" in err_msg:
            emit({
                "ok": False,
                "changed": False,
                "error_key": "fingerprint_mismatch",
                "approval": latest_safe,
                "message": err_msg,
            })
            return
        emit({
            "ok": False,
            "changed": False,
            "error_key": "refused",
            "approval": latest_safe,
            "message": err_msg,
        })
        return
    except PmError as err:
        emit({
            "ok": False,
            "changed": False,
            "error_key": "pm_error",
            "message": str(err),
        })
        return

    try:
        _wake_deliverer(ctx, slug)
    except Exception:
        pass

    emit({
        "ok": True,
        "changed": True,
        "approval": strip_hidden(out, args_text, box.now_ms()),
    })


if __name__ == "__main__":
    main()
