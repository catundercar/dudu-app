# Privacy

dudu does not collect your data. The apps have no accounts, no analytics, no advertising and no tracking, and there is no dudu server that receives your projects, conversations or usage. The full policy is on the [privacy page](https://getdudu.app/privacy/).

In short:

- **Your data stays on your machines.** Projects, coordinator conversations, threads, terminal sessions, diffs, token usage and settings are read from and written to your own computer.
- **Phones connect directly** to your computer, over your local network or a private network or tunnel you set up. Pairing uses a one-time code and a device token. You can revoke a device at any time.
- **Services you choose:**
  - **Coding agents** run on your machine under your own accounts. What they send to their providers is governed by those providers' terms.
  - **Push notifications**: if you configure Bark, ntfy or a webhook, dudu sends the notification text (project, thread title, question) to the address you entered.
  - **Environment Setup**: if you ask dudu to install a missing tool, it downloads it from its public release page (for example Python from GitHub or python.org, Git through `winget` or from GitHub).
- **This documentation** is a static site with built-in search that runs in your browser. It sets no cookies, has no analytics and loads nothing from other hosts.
