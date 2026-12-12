# 通知推送

有事等你时，dudu 可以提醒你：

- **在 Mac 上**：dudu 窗口不在前台时有新问题或 PM 新回复，会弹出 macOS 系统通知（见[桌面端](./desktop#托盘与通知)）。Windows 上暂不支持。
- **在手机上**：由桌面端或 `dudu-daemon` 通过 **Bark**、**ntfy** 或 **webhook** 推送。dudu 没有自己的推送服务器；主机会把通知文字发到你填写的服务和地址。

推送默认关闭，需要你自己开启。

## 推送通道

| 通道 | 填写什么 | 发送方式 |
| --- | --- | --- |
| **Bark**（iOS） | 带 Device Key 的 Bark 地址，例如 `https://api.day.app/<device_key>`。只填 Device Key，或填自建 Bark 的地址也可以 | JSON `POST`，包含 `title`、`body`、`group` 和 `url` |
| **ntfy** | 主题名，或完整的主题 URL。服务器默认 `https://ntfy.sh` | 向服务器发 JSON `POST`，包含 `topic`、`title`、`message`、`click` 和 `tags` |
| **Webhook** | 任何接受 JSON `POST` 的地址 | 见 [Webhook 内容](#webhook-内容) |

每条通知都带一个链接，例如 `dudu://p/<project>?thread=<id>`。在装了 dudu 的 iPhone 上点它，会打开对应的项目和线程。

## 在桌面端设置

打开网关设置（侧边栏的 **Daemon**，或 **手机** 按钮），切到 **离线推送 (Bark · ntfy · Webhook)** 标签页。

1. 打开 **启用手机离线推送**。
2. 选择 **推送通道 / Push Channel** 并填写对应字段：**Bark 推送地址 (含 Device Key)**，**ntfy 服务地址** 和 **订阅主题 / Topic**，或 **Webhook POST 地址**。已保存的密钥会被遮盖；留空即保持原值。
3. 设置静默时间 **桌面失焦满 N 秒才推送**（见下文）。
4. 在 **触发推送的事件类型** 中选择事件。
5. 点 **发送测试推送**（会先保存再发送一条测试），然后点 **保存推送设置**。

### 触发事件

| 事件 | 默认 | `dudu-daemon` 参数 |
| --- | --- | --- |
| **线程阻塞 / 等待你拍板决定** | 开 | `--blocked` |
| **PM 发起结构化提问卡片** | 开 | `--dialog` |
| **PM 普通阶段汇报与回复**（协调者的每条回复，较吵） | 关 | `--reply` |

**线程阻塞** 和 **PM 普通阶段汇报与回复** 也覆盖[远端机器](./remote-machines)上的 PM：主机大约每 30 秒读一次它们的状态。远端通知的标题以机器名开头，`project` 是 `<机器>/<项目>`，链接是 `dudu://p/<项目>?machine=<机器>&thread=<id>`。主机第一次读到某台机器时，它上面已有的内容记为已读，不会推送。

### 你在电脑前时保持安静

你在主机前工作时，dudu 不会推送到手机。以下情况会暂缓推送：

- dudu 窗口在前台，或在静默时间内曾在前台；或
- 在 macOS 上，静默时间内用过键盘或鼠标。

Mac 锁屏时，通知总是会发出。静默时间默认 60 秒；设为 `0` 关闭这项抑制。在 Windows 上只检查 dudu 窗口是否在前台。

因此被暂缓的 PM 回复视为已看过，之后不会补推。阻塞的线程则会在你离开满静默时间后照常推送。

## 用 `dudu-daemon` 设置

```sh
dudu-daemon push status                      # 查看设置（密钥已遮盖）
dudu-daemon push set --bark <bark_url_or_key> --enable
dudu-daemon push set --ntfy <topic_or_url> [--ntfy-server <url>] --enable
dudu-daemon push set --webhook <url> --enable
dudu-daemon push set --quiet-secs 120 --reply on
dudu-daemon push test                        # 发送一条测试通知
```

`push set` 的参数：

| 参数 | 含义 |
| --- | --- |
| `--enable`、`--disable` | 开启或关闭推送 |
| `--bark <url_or_key>` | 设置 Bark 地址并切换到 Bark |
| `--ntfy <topic_or_url>` | 设置 ntfy 主题（或主题 URL）并切换到 ntfy |
| `--ntfy-server <url>` | ntfy 服务器（不是 `https://ntfy.sh` 时） |
| `--webhook <url>` | 设置 webhook 地址并切换到 webhook |
| `--channel bark\|ntfy\|webhook` | 显式指定通道 |
| `--quiet-secs <N>` | 静默时间（秒，`0` 为关闭） |
| `--blocked on\|off`、`--dialog on\|off`、`--reply on\|off` | 触发事件 |
| `--json` | 以 JSON 打印保存后的设置 |

桌面端和守护进程共用同一份推送配置，即[网关文件夹](./configuration#文件与文件夹)中的 `push-config.json`。

## Webhook 内容

Webhook 收到的 JSON `POST` 形如：

```json
{
  "event": "task_blocked",
  "title": "my-project · task waiting",
  "body": "Approve database migration?",
  "project": "my-project",
  "threadId": "t-42",
  "url": "dudu://p/my-project?thread=t-42",
  "deepLink": "dudu://p/my-project?thread=t-42",
  "ts": 1767225600000
}
```

`event` 是 `task_blocked`、`quick_blocked`（临时会话）、`pm_blocked`、`pm_reply` 或 `test` 之一。`ts` 是毫秒级 Unix 时间。
