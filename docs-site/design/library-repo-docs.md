---
title: "Repository design docs in the Library"
editLink: false
---

# A unified mechanism for bringing repo design notes and project docs into the Library

::: info Design note (translation)
This is an English translation of a design note from the dudu repository; the Chinese original is on [GitHub](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/library-repo-docs.md). Status today: **Implemented**. It records the plan and trade-offs at the time it was written, so parts may differ from how dudu works today. For how to use dudu, follow the other pages. "PM" in the text means the orchestrator.
:::

> **Background**: Fable committed the final version of `docs/design/auto-dream.md` into the code repository, but it did not show up in the **Library** panel on the right of `pm-project`. The panel showed only `auto-dream-draft.md`, an old draft that had been put in the ledger `<PM_HOME>/projects/<slug>/docs/` early on. This note examines the Library's information architecture from first principles. It answers four questions: do we need both ledger docs and repo design notes, how do we keep two copies from going stale, how do we discover repo docs across projects without noise, and how does this fit with the existing groups, search, `@` and cross-machine viewing. Written 2026-11-24.
> **Status: implemented.** The three steps in section 5 were implemented on 2026-11-24. The Library has a new read-only "Repo docs" group, finalized ledger drafts are dimmed and point to the final version, and `pm.py project repo-docs` configures the scan scope. The dudu-app Library has this group too.
> In this note "orchestrator" corresponds to `pm` in code identifiers, paths and the CLI. Any coding agent (Claude Code, Codex, pi, agy, …) can be the orchestrator or a worker.

---

## 0. Core conclusions

1. **The instinct to "keep both" is right, but the two sides are not peer copies. They are upstream and downstream, with orthogonal responsibilities**:
   - **Ledger `docs` (`<PM_HOME>/projects/<slug>/docs/`) is a "private working folder"**: tied to the project itself, constant across branches, private to this machine, and editable in the panel at any time (add, delete, edit, drag-and-drop import, with `.history/` snapshots for rollback). It suits unfinished drafts, notes with private or intranet details, external input material (PDFs, screenshots), and project notes when you have no write access to the repo.
   - **Repo docs (`<repo>/docs/design/` and similar) are a "versioned engineering contract"**: tied to commits of the code tree, they evolve with the code through branch review (`review` → `land`), and they are written for all collaborators and public readers.
   - **Why the experience is split today**: `Store.library()` (`pmlib/store.py`) already brings `<repo>/docs/research/` into the `research` group and `CLAUDE.md` / `AGENTS.md` into the `instructions` group, but it leaves out repo design notes and project docs. The result is **survival of the wrong version**: old, unfinished ledger drafts stay in the Library, while a design that passes review and is merged into the repo as final disappears from it.
2. **Avoiding the double-copy mess cannot reuse the dedup direction of research reports. We use two safeguards: "explicit graduation archiving + automatic `superseded_by` demotion hints"**:
   - Research reports follow "local unredacted original first, public repo copy tagged". **For design notes the authority runs the other way: the final version in the repo is the single source of truth that evolves with the code, and the ledger draft with the same name is its predecessor.**
   - **Root fix**: after a design note is merged into the main branch, the orchestrator (or the user, with one click in the panel) archives the predecessor draft from the ledger into the existing `docs/.history/` (no data loss, restorable at any time).
   - **Safety net**: if an old draft is not archived in time, the backend matches it through explicit frontmatter or a normalized stem (for example `auto-dream-draft.md` → `auto-dream` matches `docs/design/auto-dream.md`) and attaches a read-only computed field `superseded_by` to the ledger draft. The UI sinks it to the bottom, dims it and labels it `已定稿` / `Superseded`. The top of its detail page offers a jump to the final repo version and one-click archiving. Search and `@` automatically rank it after the final repo version. **Files are never deleted silently, and the old draft is never cited by mistake.**
3. **Add a fourth read-only root, `repo_docs` (`Repo docs` / `仓库文档`). Four layers of filtering make it work out of the box in any project without flooding the panel**:
   - By default it scans the repo's conventional doc paths with `git ls-files` (`docs/` or `doc/`, plus root-level `design/`, `specs/`, `adr/`, `rfcs/`, `architecture/`, and `ARCHITECTURE.md`, `DESIGN.md`). Each project can override or turn this off in the ledger's `library.json`, so the target repo is not touched.
   - It accepts only text document extensions (`.md` / `.markdown` / `.mdx` / `.rst` / `.adoc`). It excludes static-site, build, media and translation directories, boilerplate governance files (`CHANGELOG.md` and the like), and paths that already belong to `research` and `instructions`. It sorts candidates into priority tiers and caps the list at 200 docs. Of the 27 files in `dudu`'s own `docs/`, it filters out exactly the 12 GitHub Pages pages, images and videos and the 6 reports that belong to `research`, and with zero config it picks up all 9 design notes and guides.
4. **Strictly read-only, reusing existing protocols end to end**:
   - `repo_docs` is strictly read-only in the panel (no direct edits that leave uncommitted changes in the main working tree or bypass branch review);
   - It fits automatically into sidebar search, `Cmd+K` global search, `@Library` mentions (global `@` search also drops entries that duplicate the same path under `@Files`), `[mentions]` hook path resolution and cross-machine remote viewing via `hc`. It also adds the missing triggers that refresh the Library in local mode when a task is merged (`merged`) and when `<repo>/docs` changes.

---

## 1. First principles: why "keep both", and how to cure the double-copy mess

### 1.1 What the Library is for, and the current gap

In the four-plane information architecture that `dudu` has already settled on (`docs/research/library-design.md`), project data is split strictly by responsibility:

1. **Scheduling and session runtime state**: active threads, the conversation stream, `handover.md`, delivery cursors. These belong to the board and the conversation stream, not the Library;
2. **Standing rules and experience (Memory)**: product decisions, collaboration rules, reference pointers and engineering pitfalls. These have their own Memory page, folded by topic and injected at the start of each session;
3. **Merge gates and raw debugging material**: `verify`, `.render-check`, probe scripts, process screenshots. These belong to verification and local evidence, not the Library;
4. **The project knowledge shelf (Library)**: **the single place where the human project owner and coding agents look up project specs, architecture designs, research conclusions and engineering notes**.

Looking at `Store.library(slug)` in the current `pmlib/store.py`, the three existing roots cover:

- `docs`: `<PM_HOME>/projects/<slug>/docs/**` + the archived `decisions.md` (editable);
- `research`: the ledger's `docs/research/**`, `evidence/<topic>/README.md`, and the public copies in `<repo>/docs/research/**` (read-only);
- `instructions`: `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.claude/*.md` and `.claude/rules/*.md` under `<repo>` (read-only).

So the Library does not "read only the ledger and ignore the repo". It has long read `instructions` and `docs/research/` from the repo. It just leaves out the most important documents in the code repo: **architecture and mechanism design docs (such as `docs/design/*.md` and `docs/guide.md`)**. As a result, the more formal a final version is and the closer it sits to the code (in Git), the more "invisible" it becomes in the project panel.

### 1.2 Critical assessment: why neither side can absorb the other

Before deciding to "keep both", we test two simpler one-sided alternatives:

- **Alternative A: drop ledger `docs/` and put all project docs in the code repo's `docs/`**
  - **Why it fails**:
    1. **The privacy and open-source boundary cannot be crossed**: original customer requirements the user drags into a project, deployment topologies with intranet machine addresses, and reference PDFs with business data must not go out to a public repo or external collaborators with `git push` (this matches the project's established principle `publish-design-docs`: what has no private content goes into the repo and is public, what has private content stays local).
    2. **Write access to the repo may not belong to this project alone**: users often create projects to follow third-party open-source repos or cross-team read-only or restricted repos. We cannot create untracked files or commit personal docs in someone else's repo just to keep project notes.
    3. **Writing early explorations would be too heavy**: a draft of an idea that has just taken shape needs quick edits of a few lines in the panel (atomic writes in milliseconds + `.history/` rollback). If changing a few words meant dispatching a worker, creating a worktree, making a commit and passing review, light thinking would become a heavy pipeline.

- **Alternative B: the Library reads only ledger `docs/`, and the final repo version is copied into the ledger automatically at merge time**
  - **Why it fails**:
    1. **It breaks the single source of truth (split-brain)**: after a final design enters the code repo, workers on later feature iterations revise `docs/design/*.md` on their code branches. If the ledger also keeps a static copy outside Git, any change off the branch or any `git pull` makes the two sides diverge.
    2. **It loses the version binding to the code tree**: a repo design note describes the implementation contract of the current code tree. It should be read directly from the project's main working tree, not moved byte by byte by a fragile two-way sync script.

Comparing the basic properties of the two side by side, the boundary is clear:

| Dimension | Ledger docs `<PM_HOME>/projects/<slug>/docs/` | Repo docs `<repo>/docs/design/` and similar |
| :--- | :--- | :--- |
| **Source-of-truth anchor** | **Project-scoped**: exists across branches and rebuilds, readable even with no local repo | **Tree-scoped**: committed and reviewed with the code, evolves with Git history |
| **Visibility and privacy** | **Private to this machine**: never leaks through `git push`, can hold sensitive context and external originals | **Shared or public with the repo**: directly visible to collaborators, all workers in worktrees, and open-source readers |
| **Change governance contract** | **Light direct edits**: the user edits in the panel or drags in files, with an optimistic version lock + `docs/.history/` as backup | **Git branch governance**: committed on a worker branch, reviewed independently, merged into the main branch with `pm.py land` |
| **Typical content** | Early design drafts (`*-draft.md`), external reference PDFs and images, private environment notes | Final architecture docs (`design/`, `adr/`, `specs/`, `rfcs/`), usage guides (`guide.md`) |
| **Place in the lifecycle** | **Upstream incubator** + **long-term private folder** | **Downstream final home (engineering contract archive)** |

Conclusion: **keep both, but establish a one-way graduation from "draft incubated in the ledger" to "final version in the repo", instead of treating them as two unrelated parallel lists.**

### 1.3 "Draft graduation" and anti-confusion when both copies exist

Why does a clash between `auto-dream-draft.md` (ledger) and `docs/design/auto-dream.md` (repo) cause trouble? Because both discuss the same mechanism, but **their authority is reversed**.

One key difference must be pointed out: **the dedup direction for design notes is the exact opposite of research reports (`research`). The logic of `_research_items()` must not be copied**:

- **Research reports (`research`)**: the copy in local `evidence/` or ledger `docs/research/` is the **complete, unredacted original**, and the copy in the repo's `docs/research/` is the **public, redacted version with intranet details removed**. So `_research_items()` keeps the local original as the main entry and only adds a `已公开` (`Published`) tag on the right.
- **Design docs (`docs` vs `repo_docs`)**: the ledger's `auto-dream-draft.md` is an **early draft from before review** (for example, section 0 of `auto-dream.md` explicitly rejects and revises 7 points of the draft's design!), and the repo's `docs/design/auto-dream.md` is **the only valid final version**. Copying "if there is a local copy, hide the repo copy" would hide the correct final version and feed only the rejected draft to the user and to `@` mentions, turning everything upside down.

At the same time, **a ledger file must not be silently deleted or fully hidden just because its file name is similar**. The user may well keep private pricing calculations in ledger `docs/billing-draft.md` that do not belong in the public design note `docs/design/billing.md`.

The right approach is **"explicit graduation archiving (root fix) + deterministic linking and demotion (safety net)"**:

#### Layer 1: explicit graduation archiving (reusing `docs/.history/`, no new storage concept)

Once a ledger draft has evolved into a formal repo design note and been merged into the main branch, it has done its job. It should leave the active `Documents` and move into `docs/.history/`:

1. **Orchestrator wrap-up rule (written into `pm-playbook.md`)**: when a design or refactoring thread uses ledger `docs/<draft>.md` as its blueprint, commits the final plan into the repo's `docs/` and completes the `land` merge, the orchestrator also runs the existing `pm.py project delete <slug> docs/<draft>.md --why "graduated to <repo-path>"`. `Store.delete_doc` natively moves it atomically into `docs/.history/` without losing any historical bytes. When you need to compare against the first draft, you can view or restore it at any time under History in the Library.
2. **One-click archiving in the panel**: if the draft was written by the user and not cleaned up by the orchestrator, the user can open the draft in the panel and archive it with one click (see below).

#### Layer 2: automatic `superseded_by` detection, visual demotion and cross-links (safety net while not archived)

As long as an old ledger draft has not been archived, the system identifies "the final version on the same topic" with purely deterministic rules when reading `Store.library(slug)`. It does not change any file on disk:

1. **Matching rules (highest priority first)**:
   - **Explicit declaration first**: if the YAML frontmatter at the top of the ledger Markdown has `superseded_by: docs/design/auto-dream.md` (and that path exists in `repo_docs`), link them directly;
   - **Exact normalized-stem match**: take the lowercase file name without its extension and strip one draft affix (prefix `^(?:draft|wip|rfc|proposal)[-_]+`, suffix `[-_]+(?:draft|wip|rfc|proposal|old|bak|v\d+)$`). For example:
     - ledger `auto-dream-draft.md` → normalized stem `auto-dream`;
     - repo `docs/design/auto-dream.md` → stem `auto-dream`.
     If the two stems are exactly equal (and the stem is at least 3 characters long, excluding generic words such as `readme`, `index`, `notes` and `todo`), the ledger draft is judged to have a final repo version (if several repo docs share the stem, the final version under `design/specs/adr/rfcs/architecture` is preferred).
2. **Consistent behavior in four places after a match**:
   - **Data marker**: the ledger entry carries the read-only field `"superseded_by": "docs/design/auto-dream.md"`.
   - **Library sidebar list**: the repo's `docs/design/auto-dream.md` is shown normally at full contrast in the `仓库文档` (Repo docs) group. The ledger's `auto-dream-draft.md` automatically moves to the end of the active documents in the `项目文档` (Documents) group (before the archived `decisions.md`), with lower opacity (`.opacity(.75)`) and the label `已定稿` / `Superseded` on the right.
   - **Banner at the top of the old draft's detail page**: when `auto-dream-draft.md` is opened, a prominent banner is rendered at the top of the body:
     > Finalized in repo: `docs/design/auto-dream.md`  `[Open repo doc]` · `[Archive draft]`
     Clicking "Open repo doc" switches straight to `repo_docs/docs/design/auto-dream.md`. Clicking "Archive draft" calls `projectDeleteArgv` to move the old draft into `docs/.history/`.
   - **Automatic demotion in search and `@` mentions**: in sidebar search, `Cmd+K` global search and the `@` popup, drafts with `superseded_by` rank below normal documents (in the `@` popup `tieRank` drops from `1` to `3.5`; in search, `rank + 1`). When the user types `@auto-dream`, **the first result is always the final repo version `docs/design/auto-dream.md`**.

---

## 2. Discovering and filtering repo docs without flooding the panel

A repo directory is not a clean space prepared for dudu. Like `dudu`, it may mix a GitHub Pages static site (`index.html`, `.mp4`, `.png`) into `docs/`. It may use the singular `doc/` or a root-level `rfcs/`. It may also be a Docusaurus / VitePress doc site with hundreds of pages of user manual. Discovery must both **work out of the box with zero config** and **never flood the panel on large repos**.

### 2.1 Four-stage discovery and filtering pipeline

```mermaid
flowchart LR
    A["1. Pick scan entry points\nDefault conventional paths or library.json"] --> B["2. Enumerate candidate files\ngit ls-files first / safe walk as fallback"]
    B --> C["3. Multi-dimensional noise filter\nextensions + static-site dirs + boilerplate files + cross-root dedup"]
    C --> D["4. Priority tiers and flood cap\nTier 0-3 order + hard cap of 200 + lstat check"]
```

#### Stage 1: scan entry points (default conventions + per-project config override)

1. **Zero-config default conventions (used when `repo_docs` is not configured)**:
   **Never scan the whole repo for `**/*.md`** (otherwise the `CHANGELOG.md` files of monorepo subpackages, `testdata/*.md` and PR templates would drown the panel). Scan only the locations the engineering world recognizes for docs:
   - **Main doc directory**: scan `docs` if `<repo>/docs` exists; otherwise scan the singular `doc` if `<repo>/doc` exists (matching the conventions of Rust, C/C++, Vim/Unix and other projects).
   - **Root-level architecture and spec directories**: if the repo root directly has `design/`, `specs/`, `adr/`, `rfcs/` or `architecture/`, include them too.
   - **Root-level core architecture files**: exact (case-insensitive) matches for `ARCHITECTURE.md` and `DESIGN.md` at the repo root.
     - *Why not include the root `README.md` by default?* Almost every repo has a root `README.md`. It is usually install badges and a public front page, and it is easy to confuse with `docs/README.md`. When you need to cite it, typing `@README` under `@Files` already picks it instantly. If the user wants it in the Library, one line in the config below adds it.

2. **Per-project config override (stored in the ledger at `<PM_HOME>/projects/<slug>/library.json`)**:
   - **Why keep the config in the ledger's `library.json` instead of requiring a `.dudu.json` committed to the code repo?**
     For a company's shared repos or third-party open-source libraries, users should not commit a tool-specific config file into the repo for the sake of a personal project-management view. The ledger-side `library.json` already exists (currently used to record `decisions.hidden`), comes with a file lock and atomic writes (`Store.set_library_state`), and applies the same across branches.
   - **Optional config fields**:
     ```json
     {
       "decisions": { "hidden": true, "at": "2026-11-20 14:00" },
       "repo_docs": {
         "enabled": true,
         "include": ["docs", "packages/core/docs", "README.md"],
         "exclude": ["docs/api-generated", "docs/legacy"]
       }
     }
     ```
     - `enabled: false`: turns it off in one step for a pure front-end marketing site or any project that does not need to show repo docs;
     - `include`: when non-empty, replaces the default scan entry points (repo-relative directories or single file paths, for example `packages/server/docs` in a monorepo);
     - `exclude`: on top of the built-in filter rules, also excludes the given repo-relative path prefixes.

#### Stage 2: enumeration source (`git ls-files` first, safe walk as fallback for non-Git directories)

- **Git repo path (main path)**: run `git --literal-pathspecs -C <repo> ls-files -z -- <entry_paths>` once (10s timeout).
  - **Advantages**: one subprocess call, usually < 10 ms; **it respects `.gitignore` by design**, so untracked local build output (such as `docs/_site/`, `docs/.vitepress/dist/` and temporary generated files) and untracked drafts are filtered out automatically.
- **Fallback for non-Git directories**: if `<repo>` is not a Git repo or `git` is not available, fall back to the safe directory walk in `Store._scan_tree` (skipping hidden entries and symlinks).
- Every candidate finally goes through `Store._walk_file(repo, parts, label)`: it must be a regular file (`S_ISREG`) inside the real path of `<repo>`, and any symlink (`S_ISLNK`) is rejected.

#### Stage 3: multi-dimensional noise filter (removing static sites, media and overlapping responsibilities)

1. **Allowlist of text document extensions**:
   - By default only these are accepted: `REPO_DOC_EXTENSIONS = {".md", ".markdown", ".mdx", ".rst", ".adoc"}` (if the user explicitly lists a single text file path such as `"doc/rfc.txt"` in `include` in `library.json`, this widens to `TEXT_EXTENSIONS`).
   - Static web pages and config (`index.html`, `*.css`, `*.js`, `sitemap.xml`, `robots.txt`, `.nojekyll`) and image, audio, video and binary assets (`*.png`, `*.jpg`, `*.svg`, `*.gif`, `*.mp4`, `*.webm`, `*.pdf`) are excluded outright. The panel cannot read these as text documents anyway (clicking one only says it is a binary file), so listing them is pure visual noise.
2. **Denylist of directory segments (case-insensitive)**:
   - Any path segment starting with `.` or `_`: this excludes in one go the internal directories of static-site frameworks such as `.vitepress`, `.docusaurus`, `.github`, `.obsidian`, `_site`, `_build`, `_static`, `_templates`, `_includes`, `_layouts` and `__snapshots__`;
   - Static asset, build output, dependency, versioned snapshot and translation mirror directories:
     ```text
     node_modules, vendor, dist, build, out, target,
     public, static, assets, images, img, media, videos, fonts, styles, stylesheets, scripts, theme, themes,
     versioned_docs, versioned_sidebars, i18n, locales, translations,
     fixtures, testdata
     ```
   - Maximum relative scan depth: `REPO_DOCS_DEPTH = 4` (the same as the existing `RESEARCH_DEPTH = 4`).
3. **Denylist of open-source governance boilerplate file names (case-insensitive)**:
   - Exclude `changelog.md`, `history.md`, `releases.md`, `contributing.md`, `code_of_conduct.md`, `license.md`, `security.md`, `pull_request_template.md` and `issue_template.md`.
4. **Cross-root dedup by responsibility (the same file must never appear twice in the Library)**:
   - Exclude `<repo>/docs/research/**` and `<repo>/evidence/**` (already handled by the `research` group);
   - Exclude `INSTRUCTION_FILES` and `.claude/rules/*.md` (already handled by the `instructions` group).

> **Measured filtering result on the `dudu` repo itself**:
> `dudu/docs/` currently has 27 paths:
> - 12 static-site and media assets (`index.html`, `.nojekyll`, `robots.txt`, `sitemap.xml`, `dudu.svg`, `demo.gif`, `og.png`, `preview.png`, `shot-threads.png`, `shot-workspace.png`, `threads-lifecycle.png`, `library-memory.mp4`, `quote-and-at.mp4`, `threads-lifecycle.mp4`, etc.) → **all blocked by the extension and prefix rules**;
> - 6 public research reports (`docs/research/*.md`) → **blocked by the cross-root dedup rule (they stay in the `调研报告` (Research reports) group)**;
> - **What ends up in the `仓库文档` (Repo docs) group: exactly 9 docs**: all 7 final design notes under `docs/design/` (including `auto-dream.md`) + `docs/guide.md` + `docs/README.md`. **100% recall, zero noise.**

#### Stage 4: flood-cap gate and folding strategy (for large doc repos)

When the user attaches dudu to a large repo whose `docs/` holds hundreds of end-user tutorials or auto-generated API references:

1. **Four priority tiers and a hard cap (`REPO_DOCS_MAX = 200`)**:
   - **Tier 0**: single files listed explicitly in `library.json`;
   - **Tier 1 (design and architecture core)**: docs whose path segments include `design`, `specs`, `spec`, `adr`, `decisions`, `rfcs`, `rfc` or `architecture`, plus root-level `ARCHITECTURE.md` / `DESIGN.md`;
   - **Tier 2 (top-level overview)**: files directly under a scan entry point (such as `docs/guide.md` and `docs/README.md`);
   - **Tier 3 (all other subdirectories)**: such as `docs/guides/**` and `docs/api/**`.
   If the total number of candidates exceeds `REPO_DOCS_MAX` (200 docs), the list is truncated in order Tier 0 → Tier 1 → Tier 2 → Tier 3, so core design notes are never pushed out by masses of tutorials, and the `roots` metadata is marked `"truncated": true, "total": N` (any other file can still be found through `@Files`, which holds up to 20,000 entries).
2. **Metadata reads stay cheap**:
   - For selected Markdown files of at most `DOCUMENT_MAX` (1 MB), reuse `_read_doc_meta()` to extract the first heading (`title`), the first-paragraph summary (`summary`) and the linked task (`task`). With the 200-doc cap, reading the file heads in sequence locally takes only a few milliseconds, and a single remote `hc` JSON response stays within a few dozen KB.
3. **Adaptive folder expansion**:
   - When `repo_docs` has 15 files or fewer in total, all subdirectories (such as `design/`) are expanded by default, so opening the Library shows `auto-dream.md` at a glance;
   - When it has more than 15 files, only Tier 1 design subdirectories are expanded by default and other secondary directories are folded, keeping the first screen compact.

---

## 3. Groups, permissions and end-to-end interaction compatibility

### 3.1 Sidebar groups: why `repo_docs` is a separate fourth group instead of joining the existing `docs`

Comparing the two ways of grouping:

| Option | Approach | Fatal problem / advantage |
| :--- | :--- | :--- |
| **Merge into the existing `Documents` (not adopted)** | Put repo docs into the `root: "docs"` list | 1. **Conflicting read/write mental models**: the `Documents` group handles creating (`+`) and drag-and-drop upload. If read-only repo files were mixed in, a user who drags a file onto the `design/` folder in the panel would think it went into the code repo, while it actually lands in the ledger's private directory.<br>2. **Path namespace collisions**: when the ledger's `docs/guide.md` and the repo's `docs/guide.md` share a name, `library:docs/guide.md` cannot tell them apart. |
| **Reuse the existing preview root `repo` (not adopted)** | Add `root: "repo"` directly to `LIBRARY_ROOTS` | **Breaks the security boundary and the existing contract**: `root: "repo"` exists only for read-only previews of any repo code through `@Files` (`file:<path>`). `hooks.py` and `model.js` (and `test_views.py`, `model.test.mjs`) explicitly forbid `library:repo/...` from reading arbitrary sensitive config in the repo. |
| **Add a separate root `repo_docs` (adopted)** | `LIBRARY_ROOTS = ("docs", "repo_docs", "research", "instructions")` | The permission boundary is obvious (every group header carries `🔒 只读`, read-only), paths never collide (`library:repo_docs/docs/design/auto-dream.md`), and it has exactly the same shape as the existing `research` / `instructions`. |

The four groups of the sidebar, top to bottom:

```text
[ 搜索 Library…                ] [+] [↑] [↺]
──────────────────────────────────────────────
项目文档  1
  📄 auto-dream-draft.md            已定稿  11-22   ← matches superseded_by: sunk to the bottom and dimmed
     autoDream 后台记忆整理草稿

仓库文档  9                                🔒 只读
  ▾ design                                   7 项
    📄 auto-dream.md                        11-24  ↗
       后台记忆整理（autoDream）：审查结论与可执行定稿
    📄 pm-py-pass-two.md                    11-23  ↗
       pm.py 第二轮重构方案
    …
  📄 guide.md                               11-20
     dudu 使用指南
  📄 README.md                              11-24
     dudu docs

调研报告  6                                🔒 只读
  📊 library-design · Project Library…  已公开 11-19  ↗
  …

仓库说明  3                                🔒 只读
  📄 CLAUDE.md                              11-21
  📄 AGENTS.md                              11-18
```

Two key interaction details:

1. **The visual tree strips one redundant `docs/` shell, while data paths keep the true repo path**:
   - When files are under `docs/...` (or `doc/...`) and the user has not configured a multi-prefix monorepo `include`, the frontend group tree builder (`buildRepoDocsRows`) drops the redundant outermost `▾ docs` folder row and shows `▾ design` and `guide.md` directly. This avoids a meaningless extra `docs` indent under the "Repo docs" heading;
   - But the canonical `path` of each entry always stays the full repo-relative path `docs/design/auto-dream.md` (hover tooltips, the breadcrumb at the top of the detail page, `复制路径` (Copy path) and `@` mention links all use the real repo-relative path). If a root-level `ARCHITECTURE.md` or `rfcs/0001.md` also exists, it naturally sits at the same level.
2. **File name as the main title + H1 as the subtitle + one-click jump back to the source thread**:
   - Unlike `research` (where every file is named `README.md`, so the H1 is the main title), repo design notes have short, distinctive English file names (`auto-dream.md`, `model-selection.md`). The main line shows the file name and the second line shows the `# H1` title extracted by `_read_doc_meta` (falling back to the first-paragraph `summary` if there is no H1). You can scan file names at a glance and still understand the content from Chinese or English keywords.
   - For `docs/design/<stem>.md` the backend also calls the existing `_read_doc_meta` (which finds `task` in the body or frontmatter) and `_task_for_topic(slug, stem, tasks)` (which matches branch `dev/<stem>` or task `<slug>-<stem>`). On a match, the row ends with the existing `↗` (`hook-up`) button, which jumps back to the thread that produced the design note.

### 3.2 Why repo docs are strictly read-only in the Library

Like `research` and `instructions`, `repo_docs` is fixed at `writable: False` (`WRITABLE_ROOTS` stays `("docs", "memory", "personal")`). The reasons come from dudu's core engineering invariants:

1. **Keep the main checkout clean**: `Store._repo_dir(slug)` points to the main working tree. In dudu every change to code and repo docs is made on a separate worktree branch and merged by `pm.py land`. Allowing direct edits to main working tree files in the panel would create uncommitted changes, block later tasks' `git merge` and branch switches, and bypass code and design review.
2. **Avoid two conflicting histories**: ledger `docs` keeps old versions in `docs/.history/`. The source of truth for repo doc history is `git log`. Editing directly in the panel would create no commit, and we should not write a `.history/` into the repo either.
3. **The edit loop still works smoothly**: the top bar of a `repo_docs` detail page reuses the existing "Copy path" button from `root === 'repo'` (it copies `docs/design/auto-dream.md`). To revise a final version, the user types `@auto-dream.md 把冷却改成 12 小时` (change the cooldown to 12 hours) in the main input box and sends it to the orchestrator, which dispatches a thread to make the revision and merge it.

### 3.3 Compatibility with search, `@` mentions, in-doc links, cross-machine `hc` and live refresh

1. **Sidebar search and `Cmd+K` global project search (`search.js`)**:
   - Once `'repo_docs'` is added to `LIBRARY_ROOTS`, `searchLibrary()` and `searchProjectLibrary()` automatically cover the file name, repo path, H1 title, first-paragraph summary, source task title and cached full text of `repo_docs` entries.
   - **Prefetch optimization (`prefetchLibraryDocs`)**: today `main.js` prefetches at most 6 `root === 'docs'` documents of ≤ 64 KB. Extend it so that **in local mode (`!this.machine`)** it prefetches the 8 most recently modified active `docs` + `repo_docs` text files of ≤ 64 KB, so full-text search also hits core design notes that have never been opened. On remote machines (`this.machine`) no batch prefetch subprocesses are sent. Search uses the `title` + `summary` already returned by the `library` call, and the full text is read when a doc is opened.

2. **`@` mentions and cross-category dedup (`buildMentionMenu` + `hooks.py`)**:
   - The `@` → `Library` submenu automatically lists `repo_docs` entries (with the type label `仓库文档` / `Repo doc` on the right). Picking one creates an inline chip, serialized in the standard format:
     `[@auto-dream.md](library:repo_docs/docs/design/auto-dream.md)`
   - **Removing duplicate candidates in global `@` search (a key detail)**: repo docs appear both in `libraryItems` (`library:repo_docs/...`) and in `repoFiles` produced by `git ls-files` (`file:...`). In `buildMentionMenu`'s **global flat search mode (`category === 'all'` with a query typed)**, collect the set of repo-relative paths already covered by `repo_docs` and `instructions`, and skip entries with the same path in `indexedFiles`. Typing `@auto-dream` then shows a single Library candidate with full title and summary, and clicking the chip opens the Markdown view directly in the Library panel (the explicit `@` → `Files` submenu still keeps the full list of repo files).
   - **Context resolution for the orchestrator (`pmlib/hooks.py:mention_hints`)**: because `"repo_docs"` is in `DOCUMENT_ROOTS` and `Store.document_path(slug, "repo_docs", rel)` returns `(<repo>/<rel>, stat)`, when the user sends a message containing `[@auto-dream.md](library:repo_docs/docs/design/auto-dream.md)`, the submit hook outputs the following with no new special case:
     `library:repo_docs/docs/design/auto-dream.md -> <repo>/docs/design/auto-dream.md`

3. **Cross-root jumps for relative links inside docs (`resolveContextLink` enhancement)**:
   - Repo docs (such as the index table in `docs/README.md`, or `docs/design/auto-dream.md`) often contain relative links (such as `[pm-py-refactor.md](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/docs/design/pm-py-refactor.md)`, `[../research/library-design.md](./library-memory)` or `[pmlib/store.py](https://github.com/catundercar/dudu/blob/1fe75dd4e58029ef2260d6d28915d7bac42e117e/mods/...)` pointing to source code).
   - Extend `resolveContextLink` and `followDocLink`: when `currentDoc.root === 'repo_docs'`, first compute the repo-relative target path `resolved`:
     1. It matches a `repo_docs` entry → open that repo doc directly in the Library;
     2. It has the form `docs/research/<rel>` and matches a `research` group entry (`published === "published/<rel>"` or `path === "published/<rel>"`) → switch directly to that research report;
     3. Any other repo-relative path that does not escape the repo → fall back to `openRepoFile(resolved)` (the `root: "repo"` preview, which checks that the file is tracked by Git), so `docs/README.md` truly becomes a clickable table of contents for the project inside the panel.

4. **Cross-machine remote viewing (`hc`) and version-skew compatibility**:
   - `repo_docs` metadata comes back in the same single `pm.py project library <slug>` JSON as before, and opening a doc uses the existing `pm.py project file --root repo_docs -- <slug> <path>`. In `this.machine` mode it runs through `remotePmArgv` and is read locally on the remote machine, with **no extra `hc` round trips**.
   - **Backward compatible in both directions** (matching the on-demand update policy of machine `remote-a`):
     - New desktop app with an old remote `pm.py`: the returned JSON has no `repo_docs` entries, so the frontend simply does not show the `仓库文档` (Repo docs) group, with no error;
     - Old desktop app with a new remote `pm.py`: the old `validLibraryPayload` filters by the old `LIBRARY_ROOTS` and ignores the unknown `root: "repo_docs"`, without crashing or garbling anything;
     - No local repo directory (`_repo_dir(slug) is None`): `_repo_docs_items` returns an empty array, and ledger `docs` and `research` display normally.

5. **Fixing the refresh blind spot after local merges (`PmProject.arm` & `refresh`)**:
   - **The current gap**: in local mode `libraryStale` is triggered only by `watchFolder(<ledgerHome>/projects)`. When a worker branch is merged into the main working tree and adds `docs/design/xxx.md`, the ledger's `projects/<slug>/docs/` does not change, so a view that has already opened the Library does not re-read `library`.
   - **Light fix**:
     1. In local mode, if the main working tree has a `docs/` (or `doc/`) subdirectory, mount a separate `watchFolder` on it in `arm(cx)` (**never watch the whole `<repo>` root**, to avoid event storms from build output and `node_modules`). On a change, clear the `repo_docs/` cache and trigger `onLocalLibraryChange`;
     2. In `refresh(cx)`, record a signature of the project's set of `merged` tasks (or task state transitions). As soon as a newly merged task is detected, also set `libraryStale = true` (and `repoFilesRead = false`), so that as soon as a design thread is merged with `land`, the Library and `@` show the new final version immediately.

---

## 4. Data structures and interface contracts

### 4.1 Output of `pm.py project library <slug>`

```json
{
  "project": "dudu",
  "roots": [
    {
      "id": "docs",
      "writable": true,
      "accepts": {
        "extensions": [".adoc", ".avif", "..."],
        "max_bytes": 20971520,
        "edit_max_bytes": 1000000
      }
    },
    {
      "id": "repo_docs",
      "writable": false,
      "truncated": false,
      "total": 9
    },
    { "id": "research", "writable": false },
    { "id": "instructions", "writable": false }
  ],
  "files": [
    {
      "root": "docs",
      "path": "auto-dream-draft.md",
      "kind": "md",
      "size": 14280,
      "modified": "2026-11-22T16:10:00Z",
      "version": "180bc9a12f0-37c8",
      "writable": true,
      "show": "text",
      "title": "autoDream 后台记忆整理草稿",
      "superseded_by": "docs/design/auto-dream.md"
    },
    {
      "root": "repo_docs",
      "path": "docs/design",
      "kind": "folder",
      "size": 0,
      "modified": "2026-11-24T09:30:00Z",
      "writable": false
    },
    {
      "root": "repo_docs",
      "path": "docs/design/auto-dream.md",
      "kind": "md",
      "size": 24890,
      "modified": "2026-11-24T09:30:00Z",
      "version": "180c5102a10-613a",
      "writable": false,
      "show": "text",
      "title": "后台记忆整理（autoDream）：审查结论与可执行定稿",
      "summary": "语义判断交给一个只读 helper，校验、备份、写文件、重建索引全部由 pm.py 的确定性代码完成……",
      "task": "dudu-auto-dream-design",
      "task_title": "autoDream 后台记忆整理设计定稿"
    }
  ]
}
```

- **Reading a single file**: `pm.py project file <slug> --root repo_docs -- docs/design/auto-dream.md` (or `pm.py project file <slug> repo_docs/docs/design/auto-dream.md`). `Store._locate` checks that the path belongs to the current project's allowed set of repo docs (it passes the discovery and filtering rules, or it is in an explicit `include` and is a non-hidden, non-symlink regular file inside `<repo>`). Any path outside that set raises `FileNotFoundError`, so this never becomes an arbitrary file read.
- **Optional config CLI**:
  ```bash
  pm.py project repo-docs <slug>                          # show the effective scan entry points and filter config (JSON)
  pm.py project repo-docs <slug> --include docs --include packages/core/docs --exclude docs/api
  pm.py project repo-docs <slug> --off                    # turn off repo_docs scanning for this project (--on turns it back on)
  pm.py project repo-docs <slug> --reset                  # clear custom config and return to the default conventions
  ```

### 4.2 Bilingual UI strings (`mods/pm-project/model.js` `STRINGS`)

Following the `ui-labels-i18n` rule, every new label is defined as an English/Chinese pair:

| Key | `en` | `zh` |
| :--- | :--- | :--- |
| `libraryGroupRepoDocs` | `'Repo docs'` | `'仓库文档'` |
| `mentionTypeRepoDoc` | `'Repo doc'` | `'仓库文档'` |
| `supersededLabel` | `'Superseded'` | `'已定稿'` |
| `supersededBanner` | `path => \`Finalized in repo: ${path}\`` | `path => \`已在仓库定稿：${path}\`` |
| `openSupersededTarget` | `'Open repo doc'` | `'查看定稿'` |
| `archiveDraft` | `'Archive draft (kept in history)'` | `'归档草稿（留存历史）'` |
| `repoDocsTruncated` | `(shown, total) => \`Showing ${shown} of ${total} repo docs (use @Files for the rest)\`` | `(shown, total) => \`已展示 ${shown} / ${total} 篇仓库文档（其余可用 @Files 检索）\`` |

---

## 5. Step-by-step rollout, change list and acceptance checks

Follow the `pmlib` layered architecture strictly (`tests/test_layers.py`) and the five zero-tolerance AST ratchets (no deferred imports inside functions; no `print` / `sys.exit` / `argparse.Namespace` / direct `hc` calls in the business layers). Reuse `library.json`, which is already in `INTERNAL_PROJECT_FILES`, and add no new internal metadata file names.

### Step 1: backend discovery, filtering, `superseded_by` linking and CLI (`pmlib`)

- **Files changed**:
  1. `mods/pm-dash/skill/scripts/pmlib/store.py` (layer 1):
     - Add `"repo_docs"` to `DOCUMENT_ROOTS` and `LIBRARY_ROOTS`; add the constants `REPO_DOC_EXTENSIONS`, `REPO_DOCS_SKIP_DIRS`, `REPO_DOCS_SKIP_FILES`, `REPO_DOCS_MAX = 200`, `REPO_DOCS_DEPTH = 4` and `DRAFT_AFFIX_RE`.
     - Add `_repo_docs_config(slug)` (reads `library_state(slug).get("repo_docs")`), `_repo_docs_files(slug)` (enumerates and filters with the four-stage pipeline of section 2, returning repo-relative paths and folder rows) and `_repo_docs_items(slug)` (adds `_read_doc_meta` and the `_task_for_topic` link to the source thread).
     - In `_docs_items(slug)` (or where `library(slug)` is assembled), compute the normalized-stem map and mark ledger drafts that match a final repo version with `superseded_by` (with the explicit frontmatter `superseded_by:` as an override).
     - In `_locate(slug, root, parts, label)`, add a `root == "repo_docs"` branch: check that the target is under `_repo_dir(slug)` and in the allowed set of repo doc paths, and reuse `_walk_file` to block symlinks and directory traversal.
  2. `mods/pm-dash/skill/scripts/pmlib/commands/project.py` (layer 4):
     - Update the help text for `project file --root` and `project library`;
     - Add the subcommand `pm.py project repo-docs <slug> [--include ...] [--exclude ...] [--on | --off] [--reset]`, persisted atomically through `ctx.store.set_library_state(slug, repo_docs=...)`.
- **Unit tests and acceptance checks (`tests/test_views.py`, `tests/test_layers.py`)**:
  - Build a repo fixture that mixes `docs/index.html`, `docs/.nojekyll`, `docs/demo.gif`, `docs/library.mp4`, `docs/.vitepress/config.js`, `docs/i18n/zh/a.md`, `docs/CHANGELOG.md`, `docs/research/r1.md`, `CLAUDE.md` with `docs/design/auto-dream.md` and `docs/guide.md`. Check that `repo_docs` in `store.library(slug)` **returns only** `docs/design` (folder), `docs/design/auto-dream.md` and `docs/guide.md`, with no cross-root duplicates and no static-site clutter;
  - Check that a singular `doc/` directory, a root-level `rfcs/`, `ARCHITECTURE.md` and the non-Git fallback are all discovered correctly;
  - Check that above `REPO_DOCS_MAX`, 100% of Tier 1 (`docs/design/*`) is kept and `roots` is marked `truncated: true`;
  - Check that when the ledger has `docs/auto-dream-draft.md`, it automatically gets `"superseded_by": "docs/design/auto-dream.md"`, while generic names such as `docs/notes.md` / `docs/README.md` are not marked by mistake;
  - Check that `project file --root repo_docs` reads `docs/design/auto-dream.md` normally, while reading `docs/index.html`, `.git/config` or a symlink, and `project save/delete --root repo_docs`, are all rejected as the contract requires;
  - `python3 mods/pm-dash/skill/scripts/tests/test_layers.py` passes in full.

### Step 2: frontend group tree, final-version banner, search/`@` dedup and merge refresh (`mods/pm-project`)

- **Files changed**:
  1. `mods/pm-project/model.js`:
     - Add `'repo_docs'` to `LIBRARY_ROOTS` and `ALL_DOC_ROOTS`; add the entries from section 4.2 to `STRINGS.en` / `STRINGS.zh`;
     - `validDocItem` keeps `superseded_by`; `validLibraryPayload` keeps `truncated` / `total` on `roots`;
     - `docRank` places ledger drafts with `superseded_by` after normal documents and before `archive` (`decisions.md`);
     - Add `buildRepoDocsRows` and output a read-only group with `id: 'repo_docs'` in `libraryGroups` (it strips one shared `docs/` or `doc/` visual prefix, expands everything by default at <= 15 docs, and expands only design subdirectories at > 15 docs);
     - `documentView` exposes `supersededBy`; `resolveContextLink` supports jumps within the `repo_docs` root, jumps to public `research` reports, and returns `{ root: 'repo', path }` so the source preview handles the rest;
     - `searchLibrary` and `buildMentionMenu`: include `repo_docs` and demote `superseded_by` drafts; in `buildMentionMenu`'s global search mode (`activeCat === 'all'`), drop entries in `repoFiles` whose paths duplicate `repo_docs` / `instructions`.
  2. `mods/pm-project/search.js`:
     - Adapt the icon of Library search result rows for `repo_docs` (document icon + read-only path hint), and apply dimming and lower ranking to `superseded_by` rows.
  3. `mods/pm-project/main.js`:
     - `libraryPanel` / `libraryRow`: render the `仓库文档` (Repo docs) group, the `已定稿` (Superseded) label and the truncation notice when over the cap;
     - `docDetailView`: enable the "Copy path" button at the top for `repo_docs`; when a ledger draft with `superseded_by` is opened, render the "Finalized in repo" banner at the top (with the "Open repo doc" jump and the "Archive draft" button);
     - `prefetchLibraryDocs`: under `!this.machine`, widen the prefetch to the first 8 active `docs` + `repo_docs` files of ≤ 64 KB;
     - `arm(cx)` and `refresh(cx)`: locally, if the `<repo>/docs` (or `doc`) directory exists, mount a light `watchFolder` that clears the `repo_docs/` cache and refreshes; when `refresh` detects a change in the project's set of `merged` tasks, set `libraryStale = true` and `repoFilesRead = false`.
- **Unit tests and acceptance checks (`node --test mods/pm-project/model.test.mjs`)**:
  - Cover the order of the four groups in `libraryGroups`, stripping of a single `docs/` level, default folding of large directories, and sinking and dimming of `superseded_by` entries;
  - Cover the global `@auto-dream` mention search: `library:repo_docs/docs/design/auto-dream.md` ranks first, `docs/auto-dream-draft.md` comes after it, and no duplicate `file:docs/design/auto-dream.md` appears;
  - Cover `resolveContextLink` jumps from `docs/README.md` to `docs/design/*.md`, `docs/research/*.md` and code paths in the repo;
  - Cover graceful degradation when an old remote returns no `repo_docs`.

### Step 3: orchestrator workflow rules and end-to-end rendering acceptance

- **Files changed**:
  - `mods/pm-dash/skill/references/pm-playbook.md`, `mods/pm-dash/skill/SKILL.md`:
    - Add the `repo_docs` root to the description of `library:<root>/<path>`;
    - Add a "ledger draft graduation rule" to the merge wrap-up section: when a design or planning task has committed a draft that used to live in ledger `docs/` into the repo as final and completed `land`, also archive the old draft in the ledger (move it into `docs/.history/`).
  - `docs/README.md`: add this note and its later implementation status to the `design/` index table.
- **End-to-end acceptance checks**:
  - On the `dudu` project, open `pm-project` → `Library`. With no configuration at all, all final design notes such as `design/auto-dream.md` appear under "Repo docs" (with their Chinese H1 titles and jumps to the source thread), and none of `index.html`, `*.png` or `*.mp4` is mixed in;
  - If the ledger still has `auto-dream-draft.md`, it is automatically dimmed and marked "Superseded". Opening it offers a one-click jump to `docs/design/auto-dream.md` or one-click archiving into `.history/`;
  - `python3 tests/run_checks.py` and `python3 tests/render_check.py` both pass.
