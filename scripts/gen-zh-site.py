#!/usr/bin/env python3
"""Writes the Simplified Chinese pages of getdudu.app into site/zh/.

  python3 scripts/gen-zh-site.py site
"""
import os, sys

SITE = sys.argv[1]
GH = "https://github.com/catundercar/dudu-app"
REL = GH + "/releases/latest/download/"


def page(slug, title, desc, main, release_js=False, platform_js=False):
    path = "/zh/" + (slug + "/" if slug else "")
    en = "/" + (slug + "/" if slug else "")
    def nav_item(h, n):
        cur = ' aria-current="page"' if h == path else ""
        return f'        <a href="{h}"{cur}>{n}</a>\n'
    nav = "".join(nav_item(h, n) for h, n in [
        ("/docs/zh/", "文档"), ("/zh/download/", "下载"), ("/zh/support/", "支持"), (GH, "GitHub")])
    foot = "".join(f'        <a href="{h}">{n}</a>\n' for h, n in [
        ("/docs/zh/", "文档"), ("/zh/download/", "下载"), ("/zh/support/", "支持"), ("/zh/privacy/", "隐私"), (GH, "GitHub")])
    js = '\n  <script src="/assets/release.js" defer></script>' if release_js else ""
    pjs = '\n  <script src="/assets/platform.js"></script>' if platform_js else ""
    html = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{title}</title>
  <meta name="description" content="{desc}">
  <meta name="theme-color" content="#0a0a0c">
  <link rel="canonical" href="https://getdudu.app{path}">
  <link rel="alternate" hreflang="en" href="https://getdudu.app{en}">
  <link rel="alternate" hreflang="zh-CN" href="https://getdudu.app{path}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="dudu">
  <meta property="og:title" content="{title}">
  <meta property="og:description" content="{desc}">
  <meta property="og:url" content="https://getdudu.app{path}">
  <meta property="og:image" content="https://getdudu.app/assets/og.jpg">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="icon" type="image/png" href="/assets/favicon.png">
  <link rel="apple-touch-icon" href="/assets/icon.png">
  <script src="/assets/lang.js"></script>{pjs}
  <link rel="stylesheet" href="/assets/site.css">{js}
</head>
<body>
  <header class="site-header">
    <div class="wrap">
      <a class="brand" href="/zh/"><img src="/assets/icon.png" alt="" width="28" height="28">dudu</a>
      <nav class="nav" aria-label="主导航">
{nav}        <a class="lang" href="{en}" hreflang="en" lang="en">English</a>
      </nav>
    </div>
  </header>

{main}

  <footer class="site-footer">
    <div class="wrap">
      <span>dudu · MIT 许可</span>
      <nav aria-label="页脚">
{foot}        <a href="{en}" hreflang="en" lang="en">English</a>
      </nav>
    </div>
  </footer>
</body>
</html>
"""
    d = os.path.join(SITE, "zh", slug) if slug else os.path.join(SITE, "zh")
    os.makedirs(d, exist_ok=True)
    open(os.path.join(d, "index.html"), "w").write(html)


HOME = f"""  <main class="home">
    <section class="intro wrap">
      <h1>一个对话，让 <span class="nb">Claude Code</span>、Codex 和 Antigravity 一起写代码</h1>
      <p class="lede">需求说一次就行。dudu 把它拆成几条线程，在你自己的电脑上同时跑；需要你拿主意的问题，会发到你的 Mac 和手机上。</p>
      <div class="cta">
        <a class="button primary needs-release" data-for="mac" href="/zh/download/#macos">下载 macOS 版 <small class="version"></small></a>
        <a class="button primary needs-release" data-for="windows" href="/zh/download/#windows">下载 Windows 版 <small class="version"></small></a>
        <a class="button primary" data-for="ios" href="https://testflight.apple.com/join/nNBZmnhb">加入 iPhone 和 iPad 测试版</a>
        <a class="button primary needs-release" data-for="android" href="/zh/download/#android">下载 Android 版 <small class="version"></small></a>
        <a class="button primary needs-release" data-for="other" href="/zh/download/">查看全部下载</a>
        <a class="button primary no-release" href="https://github.com/catundercar/dudu-app/releases">首个版本即将发布</a>
        <nav class="quiet"><a data-for="mac" href="/zh/download/">Windows 及其他平台</a><a data-for="windows" href="/zh/download/">macOS 及其他平台</a><a data-for="ios android" href="/zh/download/">Mac 和 Windows 版</a><a href="/docs/zh/">文档</a><a href="https://github.com/catundercar/dudu-app">源代码</a></nav>
      </div>
      <p class="fine">免费开源，MIT 许可。<span data-for="ios android">手机端需要连接你电脑上运行的 dudu。</span></p>
    </section>

    <figure class="wrap duo">
      <div class="stage">
        <img class="mac" src="/assets/screens/mac-40.jpg" width="1380" height="860" alt="Mac 上的 dudu：协调者把一个需求拆成三条线程，其中一条正等着一张问题卡片的回答，卡片上标出了推荐选项。">
        <img class="iphone" src="/assets/screens/iphone-inbox.jpg" width="600" height="1304" alt="iPhone 上 dudu 的收件箱里是同一个问题，推荐选项排在第一。">
      </div>
      <figcaption>Codex 提了一个问题，它同时出现在 Mac 和 iPhone 上。（截图来自演示项目。）</figcaption>
    </figure>

    <section class="wrap prose" id="example">
      <h2>一个例子</h2>
      <p>演示项目是一个带计费页面的小网站。我们让 dudu 给它加上年付。</p>
    </section>

    <div class="wrap walk">
      <figure>
        <img src="/assets/screens/mac-14.jpg" width="1380" height="860" loading="lazy" alt="协调者用一张流程图和一张文件表回答计费流程的问题。">
        <figcaption>先问它现在的计费流程是怎么走的。协调者读完代码，回了一张流程图，并列出涉及的文件。</figcaption>
      </figure>
      <figure>
        <img src="/assets/screens/mac-31.jpg" width="1380" height="860" loading="lazy" alt="三条线程分别派给 Claude Code、Codex 和 Antigravity，线程面板里显示都在进行中。">
        <figcaption>再让它上线年付。它拆出三条线程：定价页的年付开关给 Claude Code，计费接口的折算给 Codex，续费提醒邮件给 Antigravity。</figcaption>
      </figure>
      <figure class="phone">
        <img src="/assets/screens/iphone-inbox.jpg" width="600" height="1304" loading="lazy" alt="iPhone 上的 dudu：收件箱里有一个待决定的问题，推荐选项排在第一。">
        <figcaption>Codex 碰到一个不该自己拿主意的问题：月付客户在账期中途升级，是现在就把没用完的天数折算抵扣，还是等下次续费再切到年付？问题发到了手机上，我们在手机上选了「现在折算抵扣」，Mac 上的同一张卡片随后也变成了已回答。</figcaption>
      </figure>
      <figure>
        <img src="/assets/screens/mac-93.jpg" width="1380" height="860" loading="lazy" alt="三条线程都已完成，汇总表列出每条线程、所用代理和通过的测试。">
        <figcaption>三条线程做完后，协调者列了一张表：每条改了什么、是哪个代理做的、跑了哪些测试。</figcaption>
      </figure>
    </div>

    <section class="wrap prose" id="phone">
      <h2>iPhone 和 iPad</h2>
      <p>手机和平板直接连你的电脑，走局域网，或者 Tailscale 这类私有网络，中间没有 dudu 的服务器。配对用一个一次性的 8 位码。手机上主要是回答问题、看 diff，代理一直在电脑上跑。</p>
      <p>iPhone 和 iPad 应用已在 TestFlight 公开测试：先安装 <a href="https://apps.apple.com/app/testflight/id899247664">TestFlight</a>，再在 iPhone 或 iPad 上打开<a href="https://testflight.apple.com/join/nNBZmnhb">测试链接</a>。<span class="needs-apk">Android 可以在<a href="/zh/download/">下载页</a>下载 APK。</span></p>
    </section>

    <div class="wrap pair">
      <figure class="phone">
        <img src="/assets/screens/iphone-diff.jpg" width="600" height="1304" loading="lazy" alt="iPhone 上的 dudu：按文件查看一个新 React 组件的 diff。">
        <figcaption>在 iPhone 上看 diff。</figcaption>
      </figure>
      <figure class="tablet">
        <img src="/assets/screens/ipad-thread.jpg" width="1032" height="1376" loading="lazy" alt="iPad 上的 dudu：协调者的回复里有流程图和表格，后面跟着一张有两个选项的问题卡片。">
        <figcaption>同一段对话在 iPad 上。</figcaption>
      </figure>
    </div>

    <section class="wrap prose" id="notes">
      <h2>安装前要知道的事</h2>
      <ul>
        <li>先装好你要用的代理并登录。dudu 用你自己的账号运行它们，和在终端里用没有区别。</li>
        <li>dudu 没有账号，也没有服务器。项目、对话和 diff 都留在你的电脑上，dudu 不收集任何数据，详见<a href="/zh/privacy/">隐私政策</a>。</li>
        <li>桌面端自带运行所需的东西（herdr-core 运行时和 Python），环境检测会检查 Python、Git 和 herdr-core。</li>
        <li>Mac 版已经过苹果签名和公证。Windows 安装包还没有代码签名，第一次打开时 Windows 会提示风险。<a href="/zh/download/">下载页</a>写了怎么打开，以及打开前怎么校验文件。</li>
        <li>暂时没有 Intel Mac 版和 Linux 桌面版。</li>
        <li>问题和建议请提到 <a href="{GH}/issues">GitHub Issues</a>。</li>
      </ul>
    </section>

    <section class="wrap prose" id="download">
      <h2>下载</h2>
      <div class="needs-release">
        <p>当前版本：<span class="version"></span>。</p>
        <div class="actions">
          <a class="button primary" href="{REL}dudu-macos-aarch64.dmg">macOS（.dmg）</a>
          <a class="button primary" href="{REL}dudu-windows-x64-setup.exe">Windows（.exe）</a>
          <a class="button primary needs-apk" href="{REL}dudu-android-arm64.apk">Android（.apk）</a>
        </div>
        <p class="fine"><a href="/zh/download/">下载页</a>上还有 Windows .msi、无界面守护进程和 SHA256SUMS.txt。</p>
      </div>
      <div class="no-release note">
        <p><strong>首个版本正在路上。</strong>在此之前，你可以<a href="/docs/zh/build-from-source">从源码编译</a>，或者在 <a href="{GH}">GitHub 仓库</a>点 Watch → Custom → Releases 等发布通知。</p>
      </div>
    </section>
    <section class="wrap prose" id="thanks">
      <h2>致谢</h2>
      <p>dudu 用到了很多开源软件，特别要感谢 <a href="https://herdr.dev">Herdr Core</a>、<a href="https://tauri.app">Tauri</a>、<a href="https://react.dev">React</a>、<a href="https://xtermjs.org">xterm.js</a> 和 <a href="https://mermaid.js.org">Mermaid</a>。完整名单在 <a href="https://github.com/catundercar/dudu-app#acknowledgements">README</a> 里。</p>
    </section>
  </main>"""

DOWNLOAD = f"""  <main class="page">
    <div class="wrap">
      <h1>下载 dudu</h1>
      <p class="updated needs-release">下面的链接始终指向 GitHub 上的最新版本<span class="version-wrap">，当前是 <span class="version"></span></span>。</p>
      <div class="no-release note"><p><strong>首个版本正在路上。</strong>发布后本页的链接才能下载。在此之前，你可以<a href="/docs/zh/">从源码编译</a>，或者在 <a href="{GH}">GitHub 仓库</a>点 Watch → Custom → Releases 等发布通知。</p></div>

      <div class="grid">
        <div class="card" id="macos">
          <h3>macOS</h3>
          <p>Apple 芯片（M1 及以后），macOS 11 及以上。</p>
          <div class="meta">dudu-macos-aarch64.dmg</div>
          <a class="button primary" href="{REL}dudu-macos-aarch64.dmg">下载 .dmg</a>
        </div>
        <div class="card" id="windows">
          <h3>Windows</h3>
          <p>Windows 10 或 11，64 位（x64）。</p>
          <div class="meta">dudu-windows-x64-setup.exe</div>
          <a class="button primary" href="{REL}dudu-windows-x64-setup.exe">下载安装程序（.exe）</a>
        </div>
      </div>

      <div class="table-scroll">
        <table>
          <thead><tr><th>文件</th><th>说明</th></tr></thead>
          <tbody>
            <tr><td><a href="{REL}dudu-macos-aarch64.dmg"><code>dudu-macos-aarch64.dmg</code></a></td><td>macOS 磁盘映像，Apple 芯片</td></tr>
            <tr><td><a href="{REL}dudu-windows-x64-setup.exe"><code>dudu-windows-x64-setup.exe</code></a></td><td>Windows 安装程序（推荐）</td></tr>
            <tr><td><a href="{REL}dudu-windows-x64.msi"><code>dudu-windows-x64.msi</code></a></td><td>Windows Installer 安装包，适合统一部署或脚本安装</td></tr>
            <tr><td><a href="{REL}SHA256SUMS.txt"><code>SHA256SUMS.txt</code></a></td><td>本版本所有文件的 SHA-256 校验值</td></tr>
          </tbody>
        </table>
      </div>
      <p>历史版本和更新说明：<a href="{GH}/releases">GitHub Releases</a>。</p>

      <div class="note">
        <p><strong>Mac 版已签名并经过公证，Windows 版还没有签名。</strong>macOS 版 dudu 用 Apple Developer ID 签名，并经过苹果公证。Windows 还没有代码签名证书，所以第一次运行安装程序时 Windows 会警告。请只从本页或 GitHub Releases 下载，并在打开前校验文件。</p>
      </div>

      <h2>校验下载的文件</h2>
      <p>把 <code>SHA256SUMS.txt</code> 和下载的文件放在同一个文件夹里，再对比校验值。</p>
      <h3>macOS（终端）</h3>
<pre><code>cd ~/Downloads
shasum -a 256 -c SHA256SUMS.txt --ignore-missing</code></pre>
      <p>你下载的那个文件对应的那一行应该以 <code>OK</code> 结尾。</p>
      <h3>Windows（PowerShell）</h3>
<pre><code>cd $HOME\\Downloads
Get-FileHash .\\dudu-windows-x64-setup.exe -Algorithm SHA256
Select-String dudu-windows-x64-setup.exe .\\SHA256SUMS.txt</code></pre>
      <p>两个哈希值应该一致（不区分大小写）。</p>

      <h2>在 macOS 上安装（Apple 芯片）</h2>
      <ol>
        <li>打开 <code>dudu-macos-aarch64.dmg</code>，把 <strong>dudu</strong> 拖进“<strong>应用程序</strong>”。</li>
        <li>从“<strong>应用程序</strong>”里打开 <strong>dudu</strong>。第一次打开时，macOS 会问是否打开从互联网下载的应用，点“<strong>打开</strong>”。</li>
      </ol>
      <p>macOS 版 dudu 只支持 Apple 芯片，暂时没有 Intel 版。</p>

      <h2>在 Windows 上安装</h2>
      <ol>
        <li>运行 <code>dudu-windows-x64-setup.exe</code>（或 <code>dudu-windows-x64.msi</code>）。</li>
        <li>如果 Microsoft Defender SmartScreen 显示“<strong>Windows 已保护你的电脑</strong>”，点“<strong>更多信息</strong>”，确认文件名无误，再点“<strong>仍要运行</strong>”。</li>
        <li>按安装程序的提示完成安装，之后 dudu 会出现在开始菜单里。</li>
      </ol>
      <p>对于新发布、下载量还少的未签名应用，SmartScreen 都会这样提示。如果你所在的组织禁止运行未签名应用，请联系管理员，或从源码编译。</p>

      <section class="needs-apk" id="android">
      <h2>Android</h2>
      <p>Android 应用和 iPhone 应用一样是手机客户端，连接你 Mac、Windows 电脑或<a href="/docs/zh/daemon">无界面守护进程</a>上运行的 dudu。需要 Android 7.0 及以上、64 位 ARM 手机（近几年的手机基本都是）。</p>
      <p><a class="button primary" href="https://github.com/catundercar/dudu-app/releases/latest/download/dudu-android-arm64.apk">下载 APK</a></p>
      <ol>
        <li>打开下载好的 <code>dudu-android-arm64.apk</code>。第一次安装时，Android 会让你允许浏览器或文件管理器安装应用，允许后点<strong>安装</strong>。</li>
        <li>配对：粘贴桌面端给出的 <code>dudu://pair</code> 链接，或手动输入地址和 8 位配对码。Android 版暂时没有扫码，也不会自动发现局域网里的主机。</li>
      </ol>
      <p>APK 没有上架 Google Play。它用 dudu 的发布密钥签名，以后的新版本可以直接覆盖安装；校验值在 <code>SHA256SUMS.txt</code> 里。</p>
      </section>

      <h2 id="iphone">iPhone 和 iPad</h2>
      <p>手机和平板客户端连接的是你 Mac 上运行的 dudu。在 Mac 应用侧栏底部点 <strong>Daemon</strong>（或 <strong>iOS</strong>）开始配对，手机或平板输入一次性的 8 位配对码即可加入。iPhone 和 iPad 应用已在 TestFlight 公开测试：先安装苹果的 <a href="https://apps.apple.com/app/testflight/id899247664">TestFlight</a> 应用，再在 iPhone 或 iPad 上打开测试链接。</p>
      <p><a class="button primary" href="https://testflight.apple.com/join/nNBZmnhb">加入 TestFlight 测试</a></p>

      <h2>从源码编译</h2>
      <p>全部代码都在 <a href="{GH}">GitHub 仓库</a>，编译步骤见仓库的 README 和<a href="/docs/zh/">文档</a>。</p>
    </div>
  </main>"""

SUPPORT = f"""  <main class="page">
    <div class="wrap">
      <h1>支持</h1>
      <p class="updated">求助、报告问题和功能建议，都在 GitHub 上进行。</p>

      <div class="grid">
        <div class="card">
          <h3>报告问题或提问</h3>
          <p>先搜索已有的 issue；如果还没人报告过，就新建一个。</p>
          <a class="button primary" href="{GH}/issues">打开 GitHub Issues</a>
        </div>
        <div class="card">
          <h3>第一次安装？</h3>
          <p>下载页写了在 macOS 和 Windows 上怎么校验文件和安装。</p>
          <a class="button" href="/zh/download/">安装说明</a>
        </div>
      </div>

      <h2>报告问题时请附上</h2>
      <ul>
        <li>dudu 版本，以及操作系统和版本（例如 Apple 芯片上的 macOS 15，或 Windows 11）。</li>
        <li>用的是哪个客户端：Mac、Windows、iPhone 还是 iPad。</li>
        <li>你做了什么，期望发生什么，实际发生了什么。</li>
        <li>有帮助的话，附一张截图。</li>
      </ul>
      <div class="note">
        <p><strong>Issue 是公开的。</strong>贴日志或截图之前，先去掉私人信息：用户名、机器名、IP 地址、文件路径、令牌、配对码，以及你不想公开的项目内容。</p>
      </div>

      <h2>常见问题</h2>
      <h3>macOS 提示 dudu“无法打开”或“已损坏”</h3>
      <p>Mac 版用 Apple Developer ID 签名并经过公证，确认一次后就能打开。如果 macOS 仍然拒绝，文件可能不完整或不是我们发布的：请从<a href="/zh/download/">下载页</a>重新下载，并校验文件。</p>
      <h3>Windows 提示“Windows 已保护你的电脑”</h3>
      <p>点“<strong>更多信息</strong>”，再点“<strong>仍要运行</strong>”。详见<a href="/zh/download/">下载页</a>。</p>
      <h3>dudu 会把我的代码或对话发到别处吗？</h3>
      <p>不会。详见<a href="/zh/privacy/">隐私政策</a>。</p>
    </div>
  </main>"""

PRIVACY = f"""  <main class="page">
    <div class="wrap">
      <h1>隐私政策</h1>
      <p class="updated">最后更新：2026 年 12 月 10 日。本页是英文版的翻译，如有出入，以<a href="/privacy/">英文版</a>为准。</p>

      <p><strong>dudu 不收集你的数据。</strong>macOS、Windows、iPhone 和 iPad 上的 dudu 应用没有账号、没有统计分析、没有广告，也不做追踪。我们没有任何接收你的项目、对话或使用情况的服务器。</p>

      <h2>你的数据留在你自己的设备上</h2>
      <p>dudu 展示的一切，包括项目、协调者对话、线程、终端会话、diff、token 用量和设置，都在你自己的电脑上读写，不会发给我们。</p>
      <ul>
        <li>桌面应用只使用它所在电脑上的文件、账本和终端会话。</li>
        <li>配对 iPhone 或 iPad 时，它通过你的局域网或你自己设置的私有隧道（例如 Tailscale 或 Cloudflare Tunnel）直接连接你的电脑。配对使用一次性配对码和保存在你设备上的设备令牌，中间没有 dudu 的中转服务。</li>
        <li>你可以随时在桌面应用里移除已配对的设备。</li>
      </ul>

      <h2>你选择使用的服务</h2>
      <p>只有在你设置或要求时，dudu 才会和其他服务通信：</p>
      <ul>
        <li><strong>编码代理。</strong>Claude Code、Codex、Antigravity 等工具用你自己的账号在你的电脑上运行。它们发给各自服务商的内容，适用这些服务商的条款和隐私政策，而不是 dudu 的。</li>
        <li><strong>推送通知。</strong>如果你配置了 Bark、ntfy 或 webhook，dudu 会把通知文字发到你填写的服务和地址。</li>
        <li><strong>运行环境安装。</strong>如果你让 dudu 安装缺少的工具，它会从这些工具的公开发布页（例如 GitHub）下载。</li>
      </ul>

      <h2>本网站</h2>
      <p>本网站是托管在 GitHub Pages 上的静态网站，不设置 cookie，也没有统计分析。你选过的界面语言只保存在你浏览器的本地存储（localStorage）里。你访问时，GitHub 可能保留标准的服务器日志（例如 IP 地址），详见 <a href="https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement">GitHub 隐私声明</a>。安装包由 GitHub Releases 提供，适用同一份声明。为了显示当前版本，首页和下载页会向 GitHub 的公开 API（<code>api.github.com</code>）查询最新版本；这个请求从你的浏览器直接发往 GitHub，除了任何一次访问 GitHub 都会带上的信息，不包含关于你的其他信息。文档搜索完全在你的浏览器里运行。</p>

      <h2>儿童</h2>
      <p>dudu 是面向开发者的工具，不面向儿童。我们不收集任何个人数据，因此也不持有任何关于儿童的数据。</p>

      <h2>变更</h2>
      <p>本政策如有变更，我们会更新本页和上面的日期。本页的修改历史公开在 <a href="{GH}">GitHub 仓库</a>中。</p>

      <h2>联系</h2>
      <p>隐私相关的问题，请在 <a href="{GH}/issues">GitHub Issues</a> 提出，或查看<a href="/zh/support/">支持页</a>。</p>
    </div>
  </main>"""

page("", "dudu：让几个编码代理在你的电脑上一起做一个项目", "dudu 把一个编码任务拆开，分给 Claude Code、Codex 和 Antigravity，在你自己的电脑上同时做，需要你决定的问题会发到手机上。免费开源。", HOME, True, platform_js=True)
page("download", "下载 · dudu", "下载 macOS（Apple 芯片）和 Windows 版 dudu，校验文件并完成首次打开。", DOWNLOAD, True)
page("support", "支持 · dudu", "获取 dudu 的帮助：在 GitHub Issues 报告问题和提问。", SUPPORT)
page("privacy", "隐私政策 · dudu", "dudu 不收集你的数据：没有账号、没有统计分析、没有服务器。", PRIVACY)
print("ok")
