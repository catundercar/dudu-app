"""Discover and read a helper agent's structured conversation transcript as SessionAnswer JSON.

Runs locally via dudu-app's Rust HostCore or remotely via `hc exec --on <machine>`.
Reuses `pmlib.agents.transcripts` so agy/claude/codex/pi transcripts produce the exact same
`items` / `from` / `earlier` / `offset` schema as `pm.py project session`.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
from typing import Any
import urllib.parse
import urllib.request

from pmlib.agents.sessions import helper_session as is_helper_opening, pm_session, reviewer_session
from pmlib.agents.transcripts import (
    SessionError,
    claude_folder,
    default_agy_dir,
    default_claude_projects,
    default_codex_sessions,
    default_pi_sessions,
    default_sessions,
    pi_folder,
    valid_session_id,
)

SUPPORTED_KINDS = ("agy", "claude", "codex", "pi")
MAX_OPENING_BYTES = 8 << 20
MAX_CODEX_OPENING_BYTES = 16 << 20
MAX_SINGLE_LINE_JSON_BYTES = 2 << 20
_DRAIN_CHUNK_BYTES = 64 << 10
_TRUNCATED_PREFIX_BYTES = 16 << 10
MAX_OPENING_LINES = 80
MAX_CODEX_OPENING_LINES = 200
MAX_CANDIDATES_PER_KIND = 500
MAX_CODEX_CANDIDATES = 2000
MAX_LAUNCH_DELTA_SECS = 900.0
MTIME_GRACE_SECS = 180.0

_HEADER_PATTERNS = (
    # [Execution Helper name for owner], [Helper name for owner], [Advisor Helper name for owner]
    (re.compile(r"\[(?:(?:Execution|Advisor)\s+)?Helper\s+([^\]]+?)\s+for\s+([^\]]+?)\]"), False),
    # 【执行 helper name，归属 owner】 / 【临时 helper name，归属 owner】 / 【只读顾问 helper name，归属 owner】
    (re.compile(r"【(?:临时|执行|只读顾问)\s+helper\s+([^】]+?)，归属\s+([^】]+?)】"), False),
    # SessionStart hook reminder: You are [read-only advisor ]helper <name> for <owner>
    (re.compile(r"You are (?:read-only advisor )?helper\s+(\S+)\s+for\s+(\S+)"), False),
    # Chinese hook reminder: 你是 <owner> 的临时/执行/只读顾问 helper <name>
    (re.compile(r"你是\s+(\S+)\s+的(?:临时|执行|只读顾问)\s*helper\s+(\S+)"), True),
)

_CODEX_META_ID_RE = re.compile(r'"(?:id|session_id)"\s*:\s*"((?:[^"\\]|\\.)*)"')
_CODEX_META_CWD_RE = re.compile(r'"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"')
_CODEX_META_TS_RE = re.compile(r'"timestamp"\s*:\s*"((?:[^"\\]|\\.)*)"')
_CODEX_META_FORK_RE = re.compile(r'"forked_from_id"\s*:\s*"[^"]+"')
_CODEX_META_SUBAGENT_RE = re.compile(r'"source"\s*:\s*(?:"subagent"|\{[^}]*"subagent")')
_CODEX_FILENAME_TS_RE = re.compile(r"rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})")
_CODEX_DATE_PARTS_RE = re.compile(r"^\d{4}$")


def _empty(reason: str) -> dict[str, Any]:
    return {
        "found": False,
        "reason": reason,
        "items": [],
        "from": 0,
        "earlier": False,
    }


def _norm_kind(raw: Any) -> str:
    trimmed = str(raw or "").strip()
    if not trimmed:
        return ""
    if trimmed[0] in ("'", '"'):
        quote = trimmed[0]
        end = trimmed.find(quote, 1)
        if end != -1:
            token = trimmed[1:end].strip()
        else:
            parts = trimmed[1:].strip().split()
            token = parts[0] if parts else ""
        if not token:
            return trimmed.lower()
    else:
        parts = trimmed.split()
        if not parts:
            return ""
        token = parts[0]

    sep_idx = max(token.rfind("/"), token.rfind("\\"))
    base = token[sep_idx + 1 :] if sep_idx != -1 else token
    base = base.lower()
    for suffix in (".exe", ".cmd", ".bat"):
        if base.endswith(suffix):
            base = base[: -len(suffix)]
            break
    if not base:
        return token.lower()

    if base in ("agy", "antigravity"):
        return "agy"
    if base in ("claude", "claude-code", "claude_code"):
        return "claude"
    if base in ("codex", "openai-codex"):
        return "codex"
    if base == "pi":
        return "pi"
    return base


def _parse_timestamp(value: Any) -> float:
    if isinstance(value, (int, float)):
        v = float(value)
        return v if v > 0 else 0.0
    text = str(value or "").strip()
    if not text:
        return 0.0
    try:
        iso = text.replace("Z", "+00:00")
        dt = datetime.fromisoformat(iso)
        return dt.timestamp()
    except (ValueError, OverflowError, OSError):
        return 0.0


def _norm_path_variants(paths: list[str]) -> list[str]:
    out: list[str] = []
    for raw in paths:
        s = str(raw or "").strip()
        if not s:
            continue
        p = Path(s).expanduser()
        cand = str(p)
        if cand not in out:
            out.append(cand)
        try:
            res = str(p.resolve())
            if res not in out:
                out.append(res)
        except OSError:
            pass
    return out


def _result_variants(raw_result: str) -> list[str]:
    clean = str(raw_result or "").strip()
    if not clean:
        return []
    out: list[str] = []
    home = str(Path.home())
    expanded = str(Path(clean).expanduser())
    for v in (clean, expanded):
        if v and v not in out:
            out.append(v)
    try:
        resolved = str(Path(expanded).resolve())
        if resolved and resolved not in out:
            out.append(resolved)
    except OSError:
        pass
    if expanded.startswith(home + "/"):
        tilde = "~" + expanded[len(home):]
        if tilde not in out:
            out.append(tilde)
    return out


def _strip_remote_prefix(raw: str) -> str:
    clean = str(raw or "").strip()
    if "/" in clean:
        return clean.rsplit("/", 1)[-1].strip()
    return clean


def _owner_variants(owner: str, project: str) -> set[str]:
    """Build strict allowed owner identifiers for this helper.

    Strictly separates PM owners (`pm-<slug>`) from task owners (`<task-id>`):
    - When `owner` is explicitly given, match that exact owner (after stripping any remote
      `<machine>/` namespace prefix). Never strip or prepend `pm-`, so task `sample-42`
      in project `sample` can never cross-match PM `pm-sample-42` of project `sample-42`.
    - When `owner` is omitted and only `project` is known, bind strictly to `pm-<slug>`.
    """
    clean_owner = _strip_remote_prefix(owner)
    if clean_owner:
        return {clean_owner}
    clean_proj = _strip_remote_prefix(project)
    if clean_proj:
        slug = clean_proj[3:] if clean_proj.startswith("pm-") and len(clean_proj) > 3 else clean_proj
        return {f"pm-{slug}"}
    return set()


def _header_owner_matches(h_owner: str, owner_variants: set[str]) -> bool:
    if not owner_variants:
        return True
    clean = _strip_remote_prefix(h_owner)
    return bool(clean and clean in owner_variants)


def _read_bounded_line(
    stream: Any,
    max_line_bytes: int,
    max_total_remaining: int,
) -> tuple[bytes, bool, int]:
    """Read at most `min(max_line_bytes, max_total_remaining)` bytes of one line.

    Returns `(line_or_prefix_bytes, was_truncated, bytes_consumed)`.
    If a single line exceeds `limit`, retains only a bounded prefix (`_TRUNCATED_PREFIX_BYTES`)
    and drains the rest of the line in fixed 64 KiB chunks until `\\n`, EOF, or budget exhaustion,
    preventing unbounded memory allocation on pathological single-line blobs while still allowing
    subsequent lines in the file to be read cleanly.
    """
    if max_total_remaining <= 0:
        return b"", False, 0
    limit = max(1, min(max_line_bytes, max_total_remaining))
    chunk = stream.readline(limit + 1)
    if not chunk:
        return b"", False, 0
    if len(chunk) <= limit or chunk.endswith(b"\n"):
        return chunk, False, len(chunk)
    consumed = len(chunk)
    prefix = chunk[:_TRUNCATED_PREFIX_BYTES]
    suffix = chunk[-_TRUNCATED_PREFIX_BYTES:]
    while consumed < max_total_remaining:
        to_read = min(_DRAIN_CHUNK_BYTES, max_total_remaining - consumed)
        tail = stream.readline(to_read)
        if not tail:
            break
        consumed += len(tail)
        if len(tail) >= _TRUNCATED_PREFIX_BYTES:
            suffix = tail[-_TRUNCATED_PREFIX_BYTES:]
        else:
            suffix = (suffix + tail)[-_TRUNCATED_PREFIX_BYTES:]
        if tail.endswith(b"\n"):
            break
    return prefix + b"\n" + suffix, True, consumed


def _in_scope(a: str, b: str) -> bool:
    if not a or not b:
        return False
    return a == b or a.startswith(b + "/") or b.startswith(a + "/")


def _decode_json_lines(raw_text: str) -> str:
    if "\\u" not in raw_text and "\\n" not in raw_text:
        return raw_text
    extras: list[str] = []
    for line in raw_text.split("\n"):
        if "\\u" not in line and "\\n" not in line:
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        extras.append(json.dumps(obj, ensure_ascii=False))
    if extras:
        return raw_text + "\n" + "\n".join(extras)
    return raw_text


def _score_opening(
    opening_text: str,
    *,
    name: str,
    owner_variants: set[str],
    result_variants: list[str],
) -> int:
    if not opening_text:
        return 0
    if pm_session(opening_text) or reviewer_session(opening_text):
        return 0

    searchable = _decode_json_lines(opening_text)
    matched_headers: list[tuple[str, str]] = []
    for pattern, swapped in _HEADER_PATTERNS:
        for m in pattern.finditer(searchable):
            h_name, h_owner = (m.group(2), m.group(1)) if swapped else (m.group(1), m.group(2))
            h_name = h_name.strip().rstrip(".,;:，。；：")
            h_owner = h_owner.strip().rstrip(".,;:，。；：")
            if h_name:
                matched_headers.append((h_name, h_owner))

    is_helper = bool(matched_headers) or is_helper_opening(opening_text)
    if not is_helper:
        return 0

    header_score = 0
    saw_other_name = False
    saw_conflicting_owner = False
    for h_name, h_owner in matched_headers:
        if name and h_name == name:
            if _header_owner_matches(h_owner, owner_variants):
                header_score = max(header_score, 4)
            else:
                saw_conflicting_owner = True
        elif name and h_name != name:
            saw_other_name = True

    # Never cross-match a helper belonging to another name or another owner/project.
    if header_score == 0 and (saw_other_name or saw_conflicting_owner):
        return 0

    result_hit = any(rv in searchable for rv in result_variants)
    if result_hit:
        if header_score >= 4:
            return 5
        if not saw_other_name and not saw_conflicting_owner:
            return 4

    return header_score


def _time_delta_ok(transcript_ts: float, started_ts: float) -> tuple[bool, float]:
    if started_ts <= 0 or transcript_ts <= 0:
        return True, 0.0
    delta = abs(transcript_ts - started_ts)
    return delta <= MAX_LAUNCH_DELTA_SECS, delta


def _agy_uri_to_path(uri: str) -> str:
    text = str(uri or "").strip()
    if not text:
        return ""
    if text.lower().startswith("file://"):
        parsed = urllib.parse.urlparse(text)
        raw_path = urllib.request.url2pathname(parsed.path or "")
        if not raw_path:
            return ""
        if parsed.netloc and parsed.netloc.lower() != "localhost":
            raw_path = f"//{parsed.netloc}{raw_path}"
        return raw_path
    return text


def _agy_summary_workspaces(agy_dir: Path) -> dict[str, list[str]]:
    db_path = agy_dir / "conversation_summaries.db"
    if not db_path.is_file():
        return {}
    out: dict[str, list[str]] = {}
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=0.5)
        try:
            for cid, raw_uris in con.execute("SELECT conversation_id, workspace_uris FROM conversation_summaries"):
                if not cid:
                    continue
                paths: list[str] = []
                try:
                    items = json.loads(raw_uris or "[]")
                except ValueError:
                    items = []
                if isinstance(items, list):
                    for uri in items:
                        p = _agy_uri_to_path(str(uri or ""))
                        if p:
                            paths.append(p)
                out[str(cid)] = paths
        finally:
            con.close()
    except sqlite3.Error:
        return {}
    return out


def _read_agy_opening(path: Path) -> tuple[str, float]:
    parts: list[str] = []
    first_ts = 0.0
    bytes_read = 0
    lines_read = 0
    try:
        with open(path, "rb") as f:
            while lines_read < MAX_OPENING_LINES and bytes_read < MAX_OPENING_BYTES:
                raw_line, truncated, consumed = _read_bounded_line(
                    f, MAX_SINGLE_LINE_JSON_BYTES, MAX_OPENING_BYTES - bytes_read
                )
                if consumed == 0:
                    break
                lines_read += 1
                bytes_read += consumed
                if truncated or not raw_line.strip():
                    continue
                line = raw_line.decode("utf-8", "replace")
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(row, dict):
                    continue
                rtype = row.get("type")
                if rtype == "PLANNER_RESPONSE":
                    break
                if not first_ts:
                    first_ts = _parse_timestamp(row.get("created_at") or row.get("timestamp"))
                if rtype == "USER_INPUT" and isinstance(row.get("content"), str):
                    parts.append(row["content"])
                parts.append(line)
    except OSError:
        return "", 0.0
    return "\n".join(parts), first_ts


def _discover_agy(
    *,
    name: str,
    owner_variants: set[str],
    result_variants: list[str],
    cwd_variants: list[str],
    started_ts: float,
) -> list[dict[str, Any]]:
    agy_dir = default_agy_dir()
    brain = agy_dir / "brain"
    if not brain.is_dir():
        return []
    since = started_ts - MTIME_GRACE_SECS if started_ts > 0 else 0.0

    summaries = _agy_summary_workspaces(agy_dir)
    matched_ws: set[str] = set()
    mismatched_ws: set[str] = set()
    if cwd_variants:
        for cid, ws_paths in summaries.items():
            if not ws_paths:
                continue
            ws_norm = _norm_path_variants(ws_paths)
            if any(_in_scope(w, c) for w in ws_norm for c in cwd_variants):
                matched_ws.add(cid)
            else:
                mismatched_ws.add(cid)

    raw_candidates: list[tuple[int, float, float, str, Path]] = []
    try:
        entries = list(brain.iterdir())
    except OSError:
        return []
    for conv_dir in entries:
        if not conv_dir.is_dir():
            continue
        cid = conv_dir.name
        if not valid_session_id(cid) or cid in mismatched_ws:
            continue
        logs = conv_dir / ".system_generated" / "logs"
        tr_path = logs / "transcript_full.jsonl"
        if not tr_path.is_file():
            tr_path = logs / "transcript.jsonl"
            if not tr_path.is_file():
                continue
        try:
            mtime = tr_path.stat().st_mtime
        except OSError:
            continue
        if since > 0 and mtime < since:
            continue
        cwd_pri = 1 if cid in matched_ws else 0
        prox = -abs(mtime - started_ts) if started_ts > 0 else mtime
        raw_candidates.append((cwd_pri, prox, mtime, cid, tr_path))

    raw_candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
    hits: list[dict[str, Any]] = []
    for cwd_pri, _prox, mtime, cid, tr_path in raw_candidates[:MAX_CANDIDATES_PER_KIND]:
        opening_text, transcript_ts = _read_agy_opening(tr_path)
        score = _score_opening(
            opening_text,
            name=name,
            owner_variants=owner_variants,
            result_variants=result_variants,
        )
        if score <= 0:
            continue
        ok, delta = _time_delta_ok(transcript_ts or mtime, started_ts)
        if not ok:
            continue
        hits.append({
            "kind": "agy",
            "id": cid,
            "path": str(tr_path),
            "score": score,
            "cwd_match": cwd_pri,
            "delta": delta,
            "mtime": mtime,
        })
    return hits


def _extract_claude_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict):
                txt = block.get("text") or block.get("content")
                if isinstance(txt, str):
                    parts.append(txt)
        return "\n".join(parts)
    if isinstance(content, dict):
        txt = content.get("content") or content.get("text")
        if isinstance(txt, str):
            return txt
    return ""


def _read_claude_opening(path: Path) -> tuple[str, float]:
    parts: list[str] = []
    first_ts = 0.0
    bytes_read = 0
    lines_read = 0
    try:
        with open(path, "rb") as f:
            while lines_read < MAX_OPENING_LINES and bytes_read < MAX_OPENING_BYTES:
                raw_line, truncated, consumed = _read_bounded_line(
                    f, MAX_SINGLE_LINE_JSON_BYTES, MAX_OPENING_BYTES - bytes_read
                )
                if consumed == 0:
                    break
                lines_read += 1
                bytes_read += consumed
                if truncated or not raw_line.strip():
                    continue
                line = raw_line.decode("utf-8", "replace")
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(row, dict):
                    continue
                rtype = row.get("type")
                msg = row.get("message") if isinstance(row.get("message"), dict) else {}
                if rtype == "assistant" or msg.get("role") == "assistant":
                    break
                if not first_ts:
                    first_ts = _parse_timestamp(row.get("timestamp"))
                if rtype == "user" or msg.get("role") == "user":
                    txt = _extract_claude_text(msg.get("content"))
                    if txt:
                        parts.append(txt)
                elif rtype == "attachment":
                    att = row.get("attachment")
                    txt = _extract_claude_text(att)
                    if txt:
                        parts.append(txt)
                parts.append(line)
    except OSError:
        return "", 0.0
    return "\n".join(parts), first_ts


def _discover_claude(
    *,
    name: str,
    owner_variants: set[str],
    result_variants: list[str],
    cwd_variants: list[str],
    started_ts: float,
) -> list[dict[str, Any]]:
    root = default_claude_projects()
    if not root.is_dir():
        return []
    since = started_ts - MTIME_GRACE_SECS if started_ts > 0 else 0.0

    preferred_folders = {claude_folder(c) for c in cwd_variants}
    raw_candidates: list[tuple[int, float, float, str, Path]] = []
    try:
        folders = list(root.iterdir())
    except OSError:
        return []
    for folder in folders:
        if not folder.is_dir():
            continue
        cwd_pri = 1 if folder.name in preferred_folders else 0
        try:
            files = list(folder.glob("*.jsonl"))
        except OSError:
            continue
        for p in files:
            sid = p.stem
            if not valid_session_id(sid):
                continue
            try:
                mtime = p.stat().st_mtime
            except OSError:
                continue
            if since > 0 and mtime < since:
                continue
            prox = -abs(mtime - started_ts) if started_ts > 0 else mtime
            raw_candidates.append((cwd_pri, prox, mtime, sid, p))

    raw_candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
    hits: list[dict[str, Any]] = []
    for cwd_pri, _prox, mtime, sid, path in raw_candidates[:MAX_CANDIDATES_PER_KIND]:
        opening_text, transcript_ts = _read_claude_opening(path)
        score = _score_opening(
            opening_text,
            name=name,
            owner_variants=owner_variants,
            result_variants=result_variants,
        )
        if score <= 0:
            continue
        ok, delta = _time_delta_ok(transcript_ts or mtime, started_ts)
        if not ok:
            continue
        hits.append({
            "kind": "claude",
            "id": sid,
            "path": str(path),
            "score": score,
            "cwd_match": cwd_pri,
            "delta": delta,
            "mtime": mtime,
        })
    return hits


def _extract_codex_meta_from_prefix(line_prefix: str) -> tuple[str, str, float, bool]:
    """Fallback metadata extractor for huge `session_meta` lines (e.g. >8 MiB)."""
    if _CODEX_META_FORK_RE.search(line_prefix) or _CODEX_META_SUBAGENT_RE.search(line_prefix):
        return "", "", 0.0, True
    sid = ""
    cwd = ""
    ts = 0.0
    m_id = _CODEX_META_ID_RE.search(line_prefix)
    if m_id:
        try:
            sid = json.loads(f'"{m_id.group(1)}"')
        except ValueError:
            pass
    m_cwd = _CODEX_META_CWD_RE.search(line_prefix)
    if m_cwd:
        try:
            cwd = json.loads(f'"{m_cwd.group(1)}"')
        except ValueError:
            pass
    m_ts = _CODEX_META_TS_RE.search(line_prefix)
    if m_ts:
        try:
            ts = _parse_timestamp(json.loads(f'"{m_ts.group(1)}"'))
        except ValueError:
            pass
    return sid, cwd, ts, False


def _read_codex_opening(path: Path, started_ts: float = 0.0) -> tuple[str, str, str, float, bool]:
    """Stream Codex rollout opening line-by-line until the first assistant/tool item.

    Handles large `session_meta` / `turn_context` / developer instruction lines (>256 KiB)
    without truncating before the first user prompt, while fast-exiting on subagents or
    out-of-window launch timestamps right after line 1.
    """
    sid = ""
    cwd = ""
    first_ts = 0.0
    parts: list[str] = []
    bytes_read = 0
    lines_read = 0
    try:
        with open(path, "rb") as stream:
            while lines_read < MAX_CODEX_OPENING_LINES and bytes_read < MAX_CODEX_OPENING_BYTES:
                raw_line, truncated, consumed = _read_bounded_line(
                    stream, MAX_SINGLE_LINE_JSON_BYTES, MAX_CODEX_OPENING_BYTES - bytes_read
                )
                if consumed == 0:
                    break
                lines_read += 1
                bytes_read += consumed
                if not raw_line.strip():
                    continue

                if truncated:
                    snippet = raw_line.decode("utf-8", "replace")
                    if '"session_meta"' in snippet:
                        p_sid, p_cwd, p_ts, p_sub = _extract_codex_meta_from_prefix(snippet)
                        if p_sub:
                            return "", "", "", 0.0, True
                        if p_sid and not sid:
                            sid = p_sid
                        if p_cwd and not cwd:
                            cwd = p_cwd
                        if p_ts and not first_ts:
                            first_ts = p_ts
                        if started_ts > 0 and first_ts > 0 and abs(first_ts - started_ts) > MAX_LAUNCH_DELTA_SECS:
                            return sid, cwd, "", first_ts, False
                    continue

                line = raw_line.decode("utf-8", "replace")
                try:
                    row = json.loads(line)
                except ValueError:
                    if '"session_meta"' in line[:512]:
                        p_sid, p_cwd, p_ts, p_sub = _extract_codex_meta_from_prefix(line[:8192])
                        if p_sub:
                            return "", "", "", 0.0, True
                        if p_sid and not sid:
                            sid = p_sid
                        if p_cwd and not cwd:
                            cwd = p_cwd
                        if p_ts and not first_ts:
                            first_ts = p_ts
                    continue
                if not isinstance(row, dict):
                    continue
                rtype = row.get("type")
                payload = row.get("payload") if isinstance(row.get("payload"), dict) else {}
                if rtype == "session_meta":
                    source = payload.get("source")
                    if (
                        payload.get("forked_from_id")
                        or source == "subagent"
                        or (isinstance(source, dict) and "subagent" in source)
                    ):
                        return "", "", "", 0.0, True
                    if not sid:
                        raw_id = payload.get("id") or payload.get("session_id")
                        if isinstance(raw_id, str) and raw_id:
                            sid = raw_id
                    if not cwd and isinstance(payload.get("cwd"), str):
                        cwd = payload["cwd"]
                    if not first_ts:
                        first_ts = _parse_timestamp(payload.get("timestamp") or row.get("timestamp"))
                    if started_ts > 0 and first_ts > 0 and abs(first_ts - started_ts) > MAX_LAUNCH_DELTA_SECS:
                        return sid, cwd, "", first_ts, False
                    continue
                if rtype == "turn_context":
                    if not cwd and isinstance(payload.get("cwd"), str):
                        cwd = payload["cwd"]
                    continue
                if rtype == "response_item":
                    if payload.get("role") == "assistant" or payload.get("type") in (
                        "reasoning",
                        "function_call",
                        "custom_tool_call",
                        "local_shell_call",
                    ):
                        break
                    if payload.get("role") == "user":
                        txt = _extract_claude_text(payload.get("content"))
                        if txt:
                            parts.append(txt)
                elif rtype == "event_msg" and payload.get("type") == "user_message":
                    txt = _extract_claude_text(payload.get("message") or payload.get("content"))
                    if txt:
                        parts.append(txt)
                elif rtype == "message" and row.get("role", "user") == "user":
                    txt = _extract_claude_text(row.get("text"))
                    if txt:
                        parts.append(txt)
    except OSError:
        return "", "", "", 0.0, False
    return sid, cwd, "\n".join(parts), first_ts, False


def _codex_candidate_priority(path: Path, mtime: float, started_ts: float) -> tuple[int, float]:
    """Prioritize Codex rollout files near `started_ts` and matching `YYYY/MM/DD` date dirs."""
    if started_ts <= 0:
        return 0, mtime
    date_match = 0
    try:
        parts = path.parts
        if len(parts) >= 4 and _CODEX_DATE_PARTS_RE.match(parts[-4]):
            y, m, d = int(parts[-4]), int(parts[-3]), int(parts[-2])
            dir_mid = datetime(y, m, d, 12, 0, 0, tzinfo=timezone.utc).timestamp()
            if abs(dir_mid - started_ts) <= 36 * 3600:
                date_match = 1
    except (ValueError, OverflowError):
        pass

    est_ts = mtime
    m_fn = _CODEX_FILENAME_TS_RE.search(path.name)
    if m_fn:
        try:
            y, mo, da, hh, mm, ss = (int(g) for g in m_fn.groups())
            local_ts = datetime(y, mo, da, hh, mm, ss).timestamp()
            utc_ts = datetime(y, mo, da, hh, mm, ss, tzinfo=timezone.utc).timestamp()
            est_ts = local_ts if abs(local_ts - started_ts) <= abs(utc_ts - started_ts) else utc_ts
        except (ValueError, OverflowError, OSError):
            pass

    return date_match, -abs(est_ts - started_ts)


def _discover_codex(
    *,
    name: str,
    owner_variants: set[str],
    result_variants: list[str],
    cwd_variants: list[str],
    started_ts: float,
) -> list[dict[str, Any]]:
    root = default_codex_sessions()
    if not root.is_dir():
        return []
    since = started_ts - MTIME_GRACE_SECS if started_ts > 0 else 0.0
    raw_files: list[tuple[int, float, float, Path]] = []
    try:
        for p in root.rglob("rollout-*.jsonl"):
            try:
                mtime = p.stat().st_mtime
            except OSError:
                continue
            if since > 0 and mtime < since:
                continue
            date_pri, prox = _codex_candidate_priority(p, mtime, started_ts)
            raw_files.append((date_pri, prox, mtime, p))
    except OSError:
        return []

    raw_files.sort(key=lambda item: (item[0], item[1], item[2]), reverse=True)
    hits: list[dict[str, Any]] = []
    for _date_pri, _prox, mtime, path in raw_files[:MAX_CODEX_CANDIDATES]:
        sid, cwd, opening_text, transcript_ts, is_sub = _read_codex_opening(path, started_ts=started_ts)
        if is_sub or not sid or not valid_session_id(sid):
            continue
        cwd_pri = 0
        if cwd_variants and cwd:
            c_norm = _norm_path_variants([cwd])
            if any(_in_scope(a, b) for a in c_norm for b in cwd_variants):
                cwd_pri = 1
        score = _score_opening(
            opening_text,
            name=name,
            owner_variants=owner_variants,
            result_variants=result_variants,
        )
        if score <= 0:
            continue
        ok, delta = _time_delta_ok(transcript_ts or mtime, started_ts)
        if not ok:
            continue
        hits.append({
            "kind": "codex",
            "id": sid,
            "path": str(path),
            "score": score,
            "cwd_match": cwd_pri,
            "delta": delta,
            "mtime": mtime,
        })
    return hits


def _discover_pi(
    *,
    name: str,
    owner_variants: set[str],
    result_variants: list[str],
    cwd_variants: list[str],
    started_ts: float,
) -> list[dict[str, Any]]:
    root = default_pi_sessions()
    if not root.is_dir():
        return []
    since = started_ts - MTIME_GRACE_SECS if started_ts > 0 else 0.0
    preferred_folders = {pi_folder(c) for c in cwd_variants}
    raw_candidates: list[tuple[int, float, float, str, Path]] = []
    try:
        folders = list(root.iterdir())
    except OSError:
        return []
    for folder in folders:
        if not folder.is_dir():
            continue
        cwd_pri = 1 if folder.name in preferred_folders else 0
        try:
            files = list(folder.glob("*.jsonl"))
        except OSError:
            continue
        for p in files:
            sid = p.stem
            if not valid_session_id(sid):
                continue
            try:
                mtime = p.stat().st_mtime
            except OSError:
                continue
            if since > 0 and mtime < since:
                continue
            prox = -abs(mtime - started_ts) if started_ts > 0 else mtime
            raw_candidates.append((cwd_pri, prox, mtime, sid, p))

    raw_candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
    hits: list[dict[str, Any]] = []
    for cwd_pri, _prox, mtime, sid, path in raw_candidates[:MAX_CANDIDATES_PER_KIND]:
        opening_text, transcript_ts = _read_claude_opening(path)
        score = _score_opening(
            opening_text,
            name=name,
            owner_variants=owner_variants,
            result_variants=result_variants,
        )
        if score <= 0:
            continue
        ok, delta = _time_delta_ok(transcript_ts or mtime, started_ts)
        if not ok:
            continue
        hits.append({
            "kind": "pi",
            "id": sid,
            "path": str(path),
            "score": score,
            "cwd_match": cwd_pri,
            "delta": delta,
            "mtime": mtime,
        })
    return hits


def resolve_helper_session(req: dict[str, Any]) -> dict[str, Any]:
    name = str(req.get("name") or "").strip()
    owner = str(req.get("owner") or "").strip()
    project = str(req.get("project") or "").strip()
    kind = _norm_kind(req.get("kind"))
    cwd = str(req.get("cwd") or "").strip()
    result = str(req.get("result") or "").strip()
    started_ts = _parse_timestamp(req.get("started_ts")) or _parse_timestamp(req.get("started"))
    before_raw = req.get("before")
    before = int(before_raw) if isinstance(before_raw, int) and before_raw > 0 else None
    limit_raw = req.get("limit")
    limit = int(limit_raw) if isinstance(limit_raw, int) and limit_raw > 0 else 80
    limit = max(1, min(limit, 200))

    if kind and kind not in SUPPORTED_KINDS:
        return _empty("unsupported_kind")

    reader = default_sessions()
    hints = [cwd] if cwd else []

    # 1. Explicit recorded session on helper entry (validated by pmlib.agents.transcripts)
    rec_sess = req.get("session")
    if isinstance(rec_sess, dict):
        skind = _norm_kind(rec_sess.get("kind")) or kind
        sid = str(rec_sess.get("id") or "").strip()
        spath = str(rec_sess.get("path") or "").strip()
        if skind in SUPPORTED_KINDS and (sid or spath):
            lookup: dict[str, Any] = {"kind": skind, "hints": hints}
            if sid:
                lookup["id"] = sid
            if spath:
                lookup["path"] = spath
            resolved = reader.transcript(lookup)
            if resolved is not None:
                try:
                    turns = reader.turns(
                        {"kind": skind, "id": sid or resolved.stem, "path": str(resolved), "hints": hints},
                        before=before,
                        limit=limit,
                    )
                    return {"found": True, **turns.to_dict()}
                except SessionError:
                    return _empty("transcript_read_error")

    if not name and not result:
        return _empty("missing_identity")

    owner_variants = _owner_variants(owner, project)
    result_variants = _result_variants(result)
    cwd_variants = _norm_path_variants([cwd]) if cwd else []
    search_kinds = (kind,) if kind in SUPPORTED_KINDS else SUPPORTED_KINDS

    candidates: list[dict[str, Any]] = []
    for k in search_kinds:
        if k == "agy":
            candidates.extend(
                _discover_agy(
                    name=name,
                    owner_variants=owner_variants,
                    result_variants=result_variants,
                    cwd_variants=cwd_variants,
                    started_ts=started_ts,
                )
            )
        elif k == "claude":
            candidates.extend(
                _discover_claude(
                    name=name,
                    owner_variants=owner_variants,
                    result_variants=result_variants,
                    cwd_variants=cwd_variants,
                    started_ts=started_ts,
                )
            )
        elif k == "codex":
            candidates.extend(
                _discover_codex(
                    name=name,
                    owner_variants=owner_variants,
                    result_variants=result_variants,
                    cwd_variants=cwd_variants,
                    started_ts=started_ts,
                )
            )
        elif k == "pi":
            candidates.extend(
                _discover_pi(
                    name=name,
                    owner_variants=owner_variants,
                    result_variants=result_variants,
                    cwd_variants=cwd_variants,
                    started_ts=started_ts,
                )
            )

    if not candidates:
        return _empty("no_transcript")

    candidates.sort(
        key=lambda c: (c["score"], c["cwd_match"], -c["delta"], c["mtime"]),
        reverse=True,
    )
    best = candidates[0]
    try:
        turns = reader.turns(
            {"kind": best["kind"], "id": best["id"], "path": best["path"], "hints": hints},
            before=before,
            limit=limit,
        )
    except SessionError as exc:
        return {**_empty("transcript_read_error"), "detail": str(exc)}

    return {"found": True, **turns.to_dict()}


def main() -> int:
    raw = sys.argv[1] if len(sys.argv) > 1 else sys.stdin.read()
    try:
        req = json.loads(raw) if raw.strip() else {}
    except ValueError as exc:
        print(f"invalid helper session request JSON: {exc}", file=sys.stderr)
        return 2
    if not isinstance(req, dict):
        print("helper session request must be a JSON object", file=sys.stderr)
        return 2
    out = resolve_helper_session(req)
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
