#!/usr/bin/env python3
"""Copy selected design notes from the dudu repository into the docs site.

The design notes live in catundercar/dudu under docs/design/. This script
downloads them at a pinned commit, rewrites relative links so they point at
GitHub (or at the copied page when that note is copied too), drops the
`[TOC]` marker (VitePress has its own outline), adds a note saying where the
text comes from, and writes the pages plus an index for each language.

Each note is published in both languages. The translation of a note lives in
scripts/design-translations/<slug>.<lang>.md, written from the original at the
commit named on its first line (`<!-- source: <sha> -->`). The script turns it
into a page the same way, and warns when the original has changed since.

    python3 scripts/sync-design-docs.py            # use the pinned commit
    python3 scripts/sync-design-docs.py --ref main # move to the latest main

The output is committed; the docs build never downloads anything.
"""

import argparse
import json
import posixpath
import re
import subprocess
import sys
import urllib.request
from pathlib import Path

REPO = "catundercar/dudu"
PINNED = "c2fddaa7a2da70bcc8b0b577a9096a66e105b5a9"
ROOT = Path(__file__).resolve().parent.parent / "docs-site"

# slug -> source note, its language, and how the index describes it.
NOTES = [
    {
        "slug": "orchestrator",
        "src": "pm-orchestration-architecture.md",
        "lang": "zh",
        "title_zh": "协调者主对话：工具权限与异步派发",
        "title_en": "The orchestrator's conversation: tool permissions and async dispatch",
        "about_zh": "协调者在主对话里能直接做什么、什么要派给 worker，派出去以后怎么异步回报、暂停和恢复。",
        "about_en": "What the orchestrator may do itself in the main conversation, what it hands to workers, and how dispatched work reports back, pauses and resumes.",
    },
    {
        "slug": "model-selection",
        "src": "model-selection.md",
        "lang": "en",
        "title_zh": "派活时的模型选择与多模型组合",
        "title_en": "Model selection and multi-model composition at dispatch",
        "about_zh": "light / standard / hard / deep 四档配置，审查用另一个模型，返工时升档。",
        "about_en": "The light / standard / hard / deep profiles, review by a different model, and escalation after a failed review.",
    },
    {
        "slug": "advisor",
        "src": "cross-model-advisor.md",
        "lang": "zh",
        "title_zh": "跨模型 Advisor：配置、咨询与会话复用",
        "title_en": "Cross-model advisor: configuration, consultation and session reuse",
        "about_zh": "worker 或协调者卡住时，把问题交给另一个模型的只读 helper 征求意见，并复用它的会话。",
        "about_en": "When a worker or the orchestrator is stuck, it asks a read-only helper on another model for advice and reuses that helper's session.",
    },
    {
        "slug": "memory-consolidation",
        "src": "auto-dream.md",
        "lang": "zh",
        "title_zh": "后台记忆整理",
        "title_en": "Background memory consolidation",
        "about_zh": "项目记忆写进去以后怎么定期合并、去重和清理过时条目，以及每一步的安全闸门。设计已定稿，尚未实现。",
        "about_en": "How project memory is merged, de-duplicated and pruned after it is written, and the safety checks around each step. Design final, not implemented yet.",
    },
    {
        "slug": "delivery-reliability",
        "src": "pm-turn-and-delivery-reliability.md",
        "lang": "zh",
        "title_zh": "消息投递与轮次状态的可靠性",
        "title_en": "Reliable message delivery and turn state",
        "about_zh": "为什么协调者会「卡住」、消息和状态会对不上，以及以台账为唯一事实源的修正方案。已实现。",
        "about_en": "Why an orchestrator could look stuck and messages and state could drift apart, and the fix built on the ledger as the single source of truth. Implemented.",
    },
    {
        "slug": "always-on",
        "src": "always-on-pm-research.md",
        "lang": "zh",
        "title_zh": "长时间值守的协调者（Always-on PM）",
        "title_en": "An always-on orchestrator",
        "about_zh": "对照 Anthropic 的《Building always-on agents》，看协调者怎么做到长时间值守：计时器、发件箱、延迟放行，以及空闲时休眠、有事件再唤醒。分五步演进的方案。",
        "about_en": "Checks dudu against Anthropic's \"Building always-on agents\" and proposes how the orchestrator can stay on duty for days: timers, an outbox, deferred approvals, and sleeping when idle until an event wakes it. A five-step plan.",
    },
    {
        "slug": "multi-repo-diff",
        "src": "task-multi-repo-diff.md",
        "lang": "zh",
        "title_zh": "任务级多仓改动查看",
        "title_en": "Viewing a task's changes across repositories",
        "about_zh": "一个任务改了多个仓库时，怎么记录它们的归属，分层显示已提交和未提交的改动，并在桌面和手机上查看。",
        "about_en": "How a task that touches several repositories records them, shows committed and uncommitted changes by layer, and serves them to desktop and phone.",
    },
    {
        "slug": "remote-projects",
        "src": "project-multi-folder-remote.md",
        "lang": "zh",
        "title_zh": "远程机器上的项目与多文件夹",
        "title_en": "Projects on remote machines, with several folders",
        "about_zh": "在远程机器上创建项目，一个项目关联零个、一个或多个平级的文件夹。",
        "about_en": "Creating a project on a remote machine, and linking a project to zero, one or several equal folders.",
    },
]

LINK = re.compile(r"(!?)\[([^\]]*)\]\(([^)\s]+)\)")


def fetch(ref: str, path: str) -> str:
    url = f"https://raw.githubusercontent.com/{REPO}/{ref}/{path}"
    with urllib.request.urlopen(url, timeout=30) as resp:
        return resp.read().decode("utf-8")


def resolve_sha(ref: str) -> str:
    if re.fullmatch(r"[0-9a-f]{40}", ref):
        return ref
    out = subprocess.run(["gh", "api", f"repos/{REPO}/commits/{ref}", "-q", ".sha"],
                         check=True, capture_output=True, text=True)
    return out.stdout.strip()


TRANSLATIONS = Path(__file__).resolve().parent / "design-translations"
SOURCE_LINE = re.compile(r"^<!-- source: ([0-9a-f]{40}) -->\n")


def page_link(note: dict, from_lang: str) -> str:
    """Site link to a note, from a page in the same language's design folder."""
    return f"./{note['slug']}"


def rewrite_links(text: str, sha: str, lang: str) -> str:
    by_src = {n["src"]: n for n in NOTES}

    def sub(m: re.Match) -> str:
        bang, label, target = m.groups()
        if re.match(r"^[a-z]+:", target) or target.startswith("#"):
            return m.group(0)
        path, _, anchor = target.partition("#")
        full = posixpath.normpath(posixpath.join("docs/design", path))
        if not bang and full.startswith("docs/design/") and posixpath.basename(full) in by_src:
            new = page_link(by_src[posixpath.basename(full)], lang)
        elif bang:
            new = f"https://raw.githubusercontent.com/{REPO}/{sha}/{full}"
        else:
            new = f"https://github.com/{REPO}/blob/{sha}/{full}"
        if anchor:
            new += "#" + anchor
        return f"{bang}[{label}]({new})"

    return LINK.sub(sub, text)


def banner(note: dict, sha: str, lang: str) -> str:
    src = f"https://github.com/{REPO}/blob/{sha}/docs/design/{note['src']}"
    if lang != note["lang"]:
        if lang == "zh":
            return (
                "::: info 设计文档（译文）\n"
                f"这是 dudu 仓库里一篇设计文档的中文译文，英文原文在 [GitHub]({src})。"
                "它记录的是写作时的方案和取舍，部分内容可能和当前实现不同，使用方法以其他文档为准。"
                "文中的「PM」就是协调者。\n:::\n"
            )
        return (
            "::: info Design note (translation)\n"
            f"This is an English translation of a design note from the dudu repository; the Chinese "
            f"original is on [GitHub]({src}). It records the plan and trade-offs at the time it was "
            "written, so parts may differ from how dudu works today. For how to use dudu, follow the "
            "other pages. \"PM\" in the text means the orchestrator.\n:::\n"
        )
    if lang == "zh":
        return (
            "::: info 设计文档\n"
            f"这是 dudu 仓库里的设计文档，原文在 [GitHub]({src})。"
            "它记录的是写作时的方案和取舍，部分内容可能和当前实现不同，使用方法以其他文档为准。"
            "文中的「PM」就是协调者。\n:::\n"
        )
    return (
        "::: info Design note\n"
        f"This is a design note from the dudu repository; the original is on [GitHub]({src}). "
        "It records the plan and trade-offs at the time it was written, so parts may differ from "
        "how dudu works today. For how to use dudu, follow the other pages. "
        "\"PM\" in the text means the orchestrator.\n:::\n"
    )


def convert(note: dict, text: str, sha: str, lang: str) -> str:
    text = text.replace("\r\n", "\n")
    text = re.sub(r"^\[TOC\]\s*\n", "", text, flags=re.M)
    text = rewrite_links(text, sha, lang)
    lines = text.split("\n")
    h1 = next(i for i, line in enumerate(lines) if line.startswith("# "))
    body = "\n".join(lines[: h1 + 1]) + "\n\n" + banner(note, sha, lang) + "\n".join(lines[h1 + 1:])
    front = "---\n" + f"title: {json.dumps(note['title_' + lang], ensure_ascii=False)}\n" + "editLink: false\n---\n\n"
    return front + body.rstrip() + "\n"


def index(lang: str) -> str:
    if lang == "zh":
        out = ["# 设计文档", "",
               "这里收录 dudu 核心功能的设计文档，原文都在 [catundercar/dudu](https://github.com/catundercar/dudu/tree/main/docs/design) 仓库。"
               "设计文档写的是当时的方案、取舍和验收标准，适合想了解 dudu 为什么这样做、或想参与开发的人。"
               "部分内容可能和当前实现不同，使用方法以其他文档为准。", ""]
        for n in NOTES:
            tag = "" if n["lang"] == "zh" else "（译自英文）"
            out += [f"## [{n['title_zh']}]({page_link(n, 'zh')}){tag}", "", n["about_zh"], ""]
    else:
        out = ["# Design notes", "",
               "These are the design notes behind dudu's core features. The originals live in the "
               "[catundercar/dudu](https://github.com/catundercar/dudu/tree/main/docs/design) repository. "
               "A design note records the plan, the trade-offs and the acceptance checks at the time it was written, "
               "for anyone who wants to know why dudu works the way it does or wants to contribute. "
               "Parts may differ from how dudu works today; for how to use dudu, follow the other pages.", "",
               "Most notes were written in Chinese; the pages marked as translations are English translations.", ""]
        for n in NOTES:
            tag = "" if n["lang"] == "en" else " (translation)"
            out += [f"## [{n['title_en']}]({page_link(n, 'en')}){tag}", "", n["about_en"], ""]
    return "\n".join(out).rstrip() + "\n"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ref", default=PINNED, help="commit or branch of catundercar/dudu")
    args = ap.parse_args()
    sha = resolve_sha(args.ref)
    if sha != PINNED:
        print(f"note: update PINNED in this script to {sha}", file=sys.stderr)
    for lang, folder in (("en", ROOT / "design"), ("zh", ROOT / "zh" / "design")):
        folder.mkdir(parents=True, exist_ok=True)
        for old in folder.glob("*.md"):
            old.unlink()
        (folder / "index.md").write_text(index(lang), encoding="utf-8")
    folders = {"en": ROOT / "design", "zh": ROOT / "zh" / "design"}
    stale = False
    for n in NOTES:
        original = fetch(sha, f"docs/design/{n['src']}")
        out = folders[n["lang"]] / f"{n['slug']}.md"
        out.write_text(convert(n, original, sha, n["lang"]), encoding="utf-8")
        print(f"wrote {out.relative_to(ROOT)}")
        other = "en" if n["lang"] == "zh" else "zh"
        tr = TRANSLATIONS / f"{n['slug']}.{other}.md"
        if not tr.exists():
            print(f"missing translation {tr.name}", file=sys.stderr)
            stale = True
            continue
        text = tr.read_text(encoding="utf-8")
        m = SOURCE_LINE.match(text)
        if not m:
            sys.exit(f"{tr.name}: first line must be <!-- source: <sha> -->")
        if m.group(1) != sha and fetch(m.group(1), f"docs/design/{n['src']}") != original:
            print(f"{tr.name} was translated from {m.group(1)[:7]}; the original has changed since", file=sys.stderr)
            stale = True
        out = folders[other] / f"{n['slug']}.md"
        out.write_text(convert(n, text[m.end():], sha, other), encoding="utf-8")
        print(f"wrote {out.relative_to(ROOT)}")
    return 1 if stale else 0


if __name__ == "__main__":
    sys.exit(main())
