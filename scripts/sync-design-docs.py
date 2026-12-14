#!/usr/bin/env python3
"""Copy selected design notes from the dudu repository into the docs site.

The design notes and research reports live in catundercar/dudu under docs/design/
and docs/research/. This script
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
PINNED = "1fe75dd4e58029ef2260d6d28915d7bac42e117e"
ROOT = Path(__file__).resolve().parent.parent / "docs-site"

# slug -> source note (under docs/<dir>/ in catundercar/dudu), its language,
# its status today, and how the index describes it. Order is the index order.
NOTES = [
    {
        "slug": "orchestrator", "src": "pm-orchestration-architecture.md", "lang": "zh",
        "status_zh": "已实现", "status_en": "Implemented",
        "title_zh": "协调者主对话：工具权限与异步派发（含编排论文调研）",
        "title_en": "The orchestrator's conversation: tool permissions and async dispatch (with a survey of orchestration research)",
        "about_zh": "协调者在主对话里能直接做什么、什么要派给 worker，派出去以后怎么异步回报、暂停和恢复。第 3 节调研了 LLMCompiler、ReWOO、MetaGPT、AutoGen / Magentic-One、LangGraph 等多 Agent 编排论文和框架，看它们怎样从结构上防止协调者越界干活。",
        "about_en": "What the orchestrator may do itself in the main conversation, what it hands to workers, and how dispatched work reports back, pauses and resumes. Section 3 surveys multi-agent orchestration papers and frameworks (LLMCompiler, ReWOO, MetaGPT, AutoGen / Magentic-One, LangGraph and others) for how they keep a coordinator from doing the work itself.",
    },
    {
        "slug": "delivery-reliability", "src": "pm-turn-and-delivery-reliability.md", "lang": "zh",
        "status_zh": "已实现，部分结构后被下一篇取代", "status_en": "Implemented; parts later replaced by the next note",
        "title_zh": "消息投递与轮次状态的可靠性",
        "title_en": "Reliable message delivery and turn state",
        "about_zh": "为什么协调者会「卡住」、消息和状态会对不上，以及以台账为唯一事实源的第一版修正。",
        "about_en": "Why an orchestrator could look stuck and messages and state could drift apart, and the first fix, built on the ledger as the single source of truth.",
    },
    {
        "slug": "stuck-root-fix", "src": "pm-stuck-root-fix.md", "lang": "zh",
        "status_zh": "已实现（跨机 worker 为实验功能）", "status_en": "Implemented (workers on other machines are experimental)",
        "title_zh": "根治协调者「卡住干活」",
        "title_en": "Fixing the orchestrator getting stuck, at the root",
        "about_zh": "从现场取证出发，重做轮次状态：轮次归约器与监督器、占用治理、恢复阶梯，以及 worker 的同样处理。",
        "about_en": "Starting from evidence of real stalls, a rework of turn state: a turn reducer and supervisor, occupation rules, recovery ladders, and the same treatment for workers.",
    },
    {
        "slug": "message-routing", "src": "pm-message-routing.md", "lang": "zh",
        "status_zh": "已实现（跨机 worker 为实验功能）", "status_en": "Implemented (workers on other machines are experimental)",
        "title_zh": "消息调度、路由与跨机传输",
        "title_en": "Message scheduling, routing and transport across machines",
        "about_zh": "发给协调者和 worker 的每条消息怎么进邮箱、怎么路由、由谁打进终端，以及跨机器、自托管 worker 的传输。",
        "about_en": "How every message to the orchestrator or a worker goes into a mailbox, how it is routed and who types it into the terminal, and the transports for workers on other machines or self-hosted nodes.",
    },
    {
        "slug": "always-on", "src": "always-on-pm-research.md", "lang": "zh",
        "status_zh": "已实现", "status_en": "Implemented",
        "title_zh": "长时间值守的协调者（Always-on PM）",
        "title_en": "An always-on orchestrator",
        "about_zh": "对照 Anthropic 的《Building always-on agents》，让协调者能长时间值守：计时器、发件箱、延迟审批，以及空闲时休眠、有事件再唤醒。",
        "about_en": "Checks dudu against Anthropic's \"Building always-on agents\" and lets the orchestrator stay on duty for days: timers, an outbox, deferred approvals, and sleeping when idle until an event wakes it.",
    },
    {
        "slug": "model-selection", "src": "model-selection.md", "lang": "en",
        "status_zh": "已实现", "status_en": "Implemented",
        "title_zh": "派活时的模型选择与多模型组合",
        "title_en": "Model selection and multi-model composition at dispatch",
        "about_zh": "light / standard / hard / deep 四档配置，审查用另一个模型，返工时升档。",
        "about_en": "The light / standard / hard / deep profiles, review by a different model, and escalation after a failed review.",
    },
    {
        "slug": "advisor", "src": "cross-model-advisor.md", "lang": "zh",
        "status_zh": "已实现", "status_en": "Implemented",
        "title_zh": "跨模型 Advisor：配置、咨询与会话复用",
        "title_en": "Cross-model advisor: configuration, consultation and session reuse",
        "about_zh": "worker 或协调者卡住时，把问题交给另一个模型的只读 helper 征求意见，并复用它的会话。",
        "about_en": "When a worker or the orchestrator is stuck, it asks a read-only helper on another model for advice and reuses that helper's session.",
    },
    {
        "slug": "memory-consolidation", "src": "auto-dream.md", "lang": "zh",
        "status_zh": "已实现（自动整理默认关闭）", "status_en": "Implemented (automatic runs off by default)",
        "title_zh": "后台记忆整理",
        "title_en": "Background memory consolidation",
        "about_zh": "项目记忆写进去以后怎么定期合并、去重和清理过时条目，以及每一步的安全闸门。",
        "about_en": "How project memory is merged, de-duplicated and pruned after it is written, and the safety checks around each step.",
    },
    {
        "slug": "library-repo-docs", "src": "library-repo-docs.md", "lang": "zh",
        "status_zh": "已实现", "status_en": "Implemented",
        "title_zh": "Library 收录仓库里的设计文档",
        "title_en": "Repository design docs in the Library",
        "about_zh": "项目 Library 怎么把代码仓库里的设计文档和台账里的项目文档放在一起，已定稿的草稿怎么标出来。",
        "about_en": "How the project Library shows the design docs from code repositories next to the project's own documents, and how a draft that has been finalized is marked.",
    },
    {
        "slug": "temp-sessions", "src": "no-workspace-agent.md", "lang": "zh",
        "status_zh": "已实现", "status_en": "Implemented",
        "title_zh": "临时会话：不需要工作区的 Agent",
        "title_en": "Temp sessions: agents without a workspace",
        "about_zh": "不建项目、不选文件夹，直接开一个 Agent 聊；闲置 12 小时自动关闭终端，需要时再转成项目。",
        "about_en": "Open an agent and talk to it without creating a project or choosing a folder; its terminal closes after 12 idle hours, and it can be promoted to a project later.",
    },
    {
        "slug": "multi-repo-diff", "src": "task-multi-repo-diff.md", "lang": "zh",
        "status_zh": "已实现（跨节点采集除外）", "status_en": "Implemented (except collection from other nodes)",
        "title_zh": "任务级多仓改动查看",
        "title_en": "Viewing a task's changes across repositories",
        "about_zh": "一个任务改了多个仓库时，怎么记录它们的归属，分层显示已提交和未提交的改动，并在桌面和手机上查看。",
        "about_en": "How a task that touches several repositories records them, shows committed and uncommitted changes by layer, and serves them to desktop and phone.",
    },
    {
        "slug": "remote-projects", "src": "project-multi-folder-remote.md", "lang": "zh",
        "status_zh": "已实现", "status_en": "Implemented",
        "title_zh": "远程机器上的项目与多文件夹",
        "title_en": "Projects on remote machines, with several folders",
        "about_zh": "在远程机器上创建项目，一个项目关联零个、一个或多个平级的文件夹。",
        "about_en": "Creating a project on a remote machine, and linking a project to zero, one or several equal folders.",
    },
    {
        "slug": "token-analytics", "src": "board-token-analytics.md", "lang": "en",
        "status_zh": "已实现", "status_en": "Implemented",
        "title_zh": "看板上的 Token 统计",
        "title_en": "Token analytics on the Board",
        "about_zh": "增量读取 Claude Code、Codex、agy 和 pi 的对话记录，在看板上统计 Token 用量、缓存命中和估算费用。",
        "about_en": "Reads Claude Code, Codex, agy and pi transcripts incrementally and shows token use, cache hits and estimated cost on the Board.",
    },
    {
        "slug": "rotation-vs-compaction", "src": "rotation-vs-compaction.md", "lang": "en", "dir": "research",
        "status_zh": "已实现", "status_en": "Implemented",
        "title_zh": "协调者会话：轮换还是上下文压缩",
        "title_en": "Orchestrator sessions: rotation or context compaction",
        "about_zh": "协调者的上下文快满时，是换一个新会话接手，还是用 Agent 自带的上下文压缩；结论是改用有引导的压缩。",
        "about_en": "When the orchestrator's context fills up, hand over to a fresh session or use the agent's own context compaction; the answer was guided compaction.",
    },
    {
        "slug": "threads-and-helpers", "src": "agents-helpers.md", "lang": "en", "dir": "research",
        "status_zh": "已实现", "status_en": "Implemented",
        "title_zh": "线程 worker 与 helper：怎么显示、活多久",
        "title_en": "Thread workers and helpers: how they show and how long they live",
        "about_zh": "交回提交的线程 worker 和交回文字结论的临时 helper，在界面上怎么显示、挂在谁下面、什么时候结束；协调者轮换后怎么保住这层关系。",
        "about_en": "How thread workers, which return commits, and temporary helpers, which return written findings, are shown, who they belong to and when they end, and how that survives an orchestrator rotation.",
    },
    {
        "slug": "deliver-vs-wait", "src": "deliver-vs-wait.md", "lang": "en", "dir": "research",
        "status_zh": "已在桌面 app 实现", "status_en": "Implemented in the desktop app",
        "title_zh": "worker 的汇报怎么送到协调者：推送还是等待",
        "title_en": "Getting worker reports to the orchestrator: push or wait",
        "about_zh": "协调者主动等 worker 汇报，还是由 dudu 在协调者空闲时把汇报推过去；桌面 app 里用推送。",
        "about_en": "Whether the orchestrator waits for a worker's report or dudu delivers it when the orchestrator is idle; the desktop app delivers.",
    },
    {
        "slug": "library-memory", "src": "library-design.md", "lang": "en", "dir": "research",
        "status_zh": "已实现", "status_en": "Implemented",
        "title_zh": "项目 Library 与记忆的设计",
        "title_en": "Designing the project Library and Memory",
        "about_zh": "参考 Cursor Projects 和 Claude Projects，确定 Library 里放什么、不放什么，记忆为什么单独一页、怎么分组。",
        "about_en": "Drawing on Cursor Projects and Claude Projects: what goes into the Library and what does not, and why memories get their own page and how they are grouped.",
    },
]


def src_path(note: dict) -> str:
    return f"docs/{note.get('dir', 'design')}/{note['src']}"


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


def rewrite_links(note: dict, text: str, sha: str, lang: str) -> str:
    by_path = {src_path(n): n for n in NOTES}
    base = posixpath.dirname(src_path(note))

    def sub(m: re.Match) -> str:
        bang, label, target = m.groups()
        if re.match(r"^[a-z]+:", target) or target.startswith("#"):
            return m.group(0)
        path, _, anchor = target.partition("#")
        full = posixpath.normpath(posixpath.join(base, path))
        if not bang and full in by_path:
            new = page_link(by_path[full], lang)
        elif bang:
            new = f"https://raw.githubusercontent.com/{REPO}/{sha}/{full}"
        else:
            new = f"https://github.com/{REPO}/blob/{sha}/{full}"
        if anchor:
            new += "#" + anchor
        return f"{bang}[{label}]({new})"

    return LINK.sub(sub, text)


def banner(note: dict, sha: str, lang: str) -> str:
    src = f"https://github.com/{REPO}/blob/{sha}/{src_path(note)}"
    research = note.get("dir") == "research"
    if lang == "zh":
        kind = "调研报告" if research else "设计文档"
        what = "它记录的是写作时的调研和结论" if research else "它记录的是写作时的方案和取舍"
        head = (f"::: info {kind}（译文）\n这是 dudu 仓库里一篇{kind}的中文译文，英文原文在 [GitHub]({src})。"
                if lang != note["lang"] else f"::: info {kind}\n这是 dudu 仓库里的{kind}，原文在 [GitHub]({src})。")
        return (head + f"当前状态：**{note['status_zh']}**。{what}，部分内容可能和当前实现不同，使用方法以其他文档为准。"
                "文中的「PM」就是协调者。\n:::\n")
    kind = "Research report" if research else "Design note"
    what = "the research and conclusions" if research else "the plan and trade-offs"
    head = (f"::: info {kind} (translation)\nThis is an English translation of a {kind.lower()} from the dudu repository; "
            f"the Chinese original is on [GitHub]({src}). "
            if lang != note["lang"] else f"::: info {kind}\nThis is a {kind.lower()} from the dudu repository; the original is on [GitHub]({src}). ")
    return (head + f"Status today: **{note['status_en']}**. It records {what} at the time it was written, so parts may "
            "differ from how dudu works today. For how to use dudu, follow the other pages. "
            "\"PM\" in the text means the orchestrator.\n:::\n")


# A placeholder such as <reason> or <turn duration> in prose would be read as
# an HTML tag by VitePress (Vue), which fails the build on an unclosed one.
# Escape every "<letter" outside code, except <br> and <https://...> autolinks.
PLACEHOLDER = re.compile(r"(?<!\\)<(?=[A-Za-z])(?!br\s*/?>|https?://)")


def escape_placeholders(text: str) -> str:
    out, fenced = [], False
    for line in text.split("\n"):
        if line.lstrip().startswith(("```", "~~~")):
            fenced = not fenced
        elif not fenced:
            parts = re.split(r"(`+[^`]*`+)", line)
            line = "".join(p if i % 2 else PLACEHOLDER.sub(r"\\<", p) for i, p in enumerate(parts))
        out.append(line)
    return "\n".join(out)


def convert(note: dict, text: str, sha: str, lang: str) -> str:
    text = text.replace("\r\n", "\n")
    text = re.sub(r"^\[TOC\]\s*\n", "", text, flags=re.M)
    text = rewrite_links(note, text, sha, lang)
    text = escape_placeholders(text)
    lines = text.split("\n")
    h1 = next(i for i, line in enumerate(lines) if line.startswith("# "))
    body = "\n".join(lines[: h1 + 1]) + "\n\n" + banner(note, sha, lang) + "\n".join(lines[h1 + 1:])
    front = "---\n" + f"title: {json.dumps(note['title_' + lang], ensure_ascii=False)}\n" + "editLink: false\n---\n\n"
    return front + body.rstrip() + "\n"


def index(lang: str) -> str:
    zh = lang == "zh"
    if zh:
        out = ["# 设计文档", "",
               "这里收录 dudu 核心功能的设计文档和调研报告，原文都在 [catundercar/dudu](https://github.com/catundercar/dudu/tree/main/docs) 仓库。"
               "它们写的是当时的方案、取舍和验收标准，适合想了解 dudu 为什么这样做、或想参与开发的人。"
               "每篇都标了现在的实现状态；部分细节可能和当前实现不同，使用方法以其他文档为准。", ""]
    else:
        out = ["# Design notes", "",
               "These are the design notes and research reports behind dudu's core features. The originals live in the "
               "[catundercar/dudu](https://github.com/catundercar/dudu/tree/main/docs) repository. "
               "They record the plan, the trade-offs and the acceptance checks at the time they were written, "
               "for anyone who wants to know why dudu works the way it does or wants to contribute. "
               "Each one is marked with its status today; details may differ from how dudu works now, "
               "so for how to use dudu, follow the other pages.", "",
               "Most were written in Chinese; the pages marked as translations are English translations.", ""]
    groups = (("design", "设计文档" if zh else "Design notes"), ("research", "调研报告" if zh else "Research reports"))
    for key, heading in groups:
        out += [f"## {heading}", ""]
        for n in NOTES:
            if n.get("dir", "design") != key:
                continue
            if zh:
                tag = "" if n["lang"] == "zh" else "（译自英文）"
                out += [f"### [{n['title_zh']}]({page_link(n, 'zh')}){tag}", "",
                        f"**{n['status_zh']}**。{n['about_zh']}", ""]
            else:
                tag = "" if n["lang"] == "en" else " (translation)"
                out += [f"### [{n['title_en']}]({page_link(n, 'en')}){tag}", "",
                        f"**{n['status_en']}.** {n['about_en']}", ""]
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
        original = fetch(sha, src_path(n))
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
        if m.group(1) != sha and fetch(m.group(1), src_path(n)) != original:
            print(f"{tr.name} was translated from {m.group(1)[:7]}; the original has changed since", file=sys.stderr)
            stale = True
        out = folders[other] / f"{n['slug']}.md"
        out.write_text(convert(n, text[m.end():], sha, other), encoding="utf-8")
        print(f"wrote {out.relative_to(ROOT)}")
    return 1 if stale else 0


if __name__ == "__main__":
    sys.exit(main())
