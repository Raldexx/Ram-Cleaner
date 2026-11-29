<div align="center">

<img src="src-tauri/icons/icon.png" alt="RAM Cleaner logo" width="120" />

# RAM Cleaner

**Free up RAM on Windows in one click, or let it do it for you from the tray.**

A small, fast memory cleaner built with Rust and Tauri 2. Live gauge, real app icons,
and protection for the apps you never want touched.

[![Release](https://img.shields.io/github/v/release/Raldexx/ram-cleaner?style=for-the-badge&color=396cd8)](https://github.com/Raldexx/ram-cleaner/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/Raldexx/ram-cleaner/total?style=for-the-badge&color=4f63f0)](https://github.com/Raldexx/ram-cleaner/releases)
![Platform](https://img.shields.io/badge/Windows-10%20%7C%2011-0078d4?style=for-the-badge&logo=windows11&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-2021-dea584?style=for-the-badge&logo=rust&logoColor=black)
![Tauri](https://img.shields.io/badge/Tauri-2-24c8db?style=for-the-badge&logo=tauri&logoColor=white)

[Download](#download) ·
[Features](#features) ·
[How it works](#how-it-works) ·
[Settings](#settings) ·
[Build from source](#build-from-source) ·
[FAQ](#faq)

</div>

<!--
  Add a screenshot: save it as docs/screenshot.png, then remove the comment markers
  around the image line below so it shows up.

  ![RAM Cleaner](docs/screenshot.png)
-->

---

## Download

1. Open the [latest release](https://github.com/Raldexx/ram-cleaner/releases/latest).
2. Download the `RAM.Cleaner_x.y.z_x64-setup.exe` installer and run it.
3. If Windows SmartScreen says *"Windows protected your PC"*, click **More info**, then **Run anyway**.
   The installer is not code signed yet, so Windows shows this for every new unsigned app.

Requires Windows 10 or 11 (64-bit). The WebView2 runtime is included in Windows 11; on Windows 10 the
installer downloads it if it is missing.

---

## Features

**See what is using your memory**

- Large live RAM gauge with used, available and total memory. It turns orange at 80% and red at 90%.
- Running apps grouped by name, so 12 Chrome processes show up as one row with their combined memory.
- Real app icons, friendly names (`msedge.exe` becomes *Microsoft Edge*) and a memory bar per app.
- Need the details? Click a row to expand it and see every process ID with its own memory and a Clean button.
- Fuzzy search by name or process ID: typing `chm` finds Chrome.
- Sort by memory or name.

**Clean what you want, leave the rest**

- Clean everything with one button, a single app, or a single process.
- **Whitelist:** apps that are never cleaned.
- **Blacklist:** switch the clean mode to *Blacklist only* and just those apps are cleaned.
- **Critical apps:** while a game or editor from this list is running, cleaning pauses and asks first.
- Typeahead suggestions and one-click quick add for the apps using the most memory.

**Runs quietly in the background**

- Auto clean on a schedule (every N minutes) or whenever RAM usage passes a threshold.
- Closing or minimizing the window destroys it completely, but the app keeps running in the system tray. Left-click the tray icon and the window is built again.
- Optional start with Windows, minimized straight to the tray.
- While the window is closed there is no interface at all, so nothing is drawn, polled or animated, and the WebView2 (Edge) processes are gone.

**See how your RAM behaved**

- A **History** page shows RAM usage as a line chart for the last hour, 24 hours or 7 days. Hover to see
  the exact value, and green markers show when a clean happened.
- A heatmap of average usage by day and hour shows when your RAM is busiest.
- A list of recent cleans (manual or automatic) with how much each one freed.
- The history is stored only on your PC, for 7 days.

**Looks at home on Windows**

- Available in English, Spanish and Turkish. The first launch follows your Windows language, and you can
  change it any time in **General**. The tray menu and the installer follow it too.
- Updates: the app checks GitHub once a day and offers to install a new version (can be turned off).
- Follows the Windows accent color.
- Light and dark themes: Auto (follows Windows), Light or Dark from the button in the top bar.
- First-run welcome tour that sets up auto clean and startup.

---

## How it works

```mermaid
flowchart LR
    UI["Interface<br/>HTML · CSS · JS"] -- "invoke()" --> Cmd["Tauri commands<br/>lib.rs"]
    Cmd --> Win["Win32 APIs<br/>EnumProcesses · EmptyWorkingSet"]
    Auto["Auto-clean thread<br/>smart.rs"] --> Win
    Auto -- "events" --> UI
    Cmd --> Cfg[("settings.json")]
    Rec["Sampler thread<br/>every 10 s"] --> Hist[("history.json")]
    Cmd --> Hist
    Cmd -- "updater plugin" --> GH["GitHub Releases"]
```

A clean runs these steps:

1. List all running processes and read their memory use.
2. If a **critical app** is running, stop and ask for confirmation.
3. Apply the **whitelist** and **blacklist** to decide which processes to touch.
4. Call `EmptyWorkingSet` on each of them. This asks Windows to move their idle memory pages out of the
   app's working set.
5. Report how much available memory grew.

### What cleaning does, and what it does not

| It does | It does not |
| --- | --- |
| Free RAM right now, which helps before a game, a build or a render | Close, pause or kill any app |
| Keep working while the window is in the tray | Make an idle PC faster |
| Leave whitelisted apps completely alone | Keep the freed memory free forever |

Windows does not throw the trimmed pages away. It parks them on its standby list and gives them back the
moment an app asks for them, so some memory returns as apps wake up, and an app may stutter for a moment
while it reloads. That is normal. Cleaning is most useful right before you need a lot of free RAM.

### How the app keeps its own memory small

The interface is drawn by WebView2 (the Edge engine that comes with Windows), which runs as several
`msedgewebview2.exe` processes. That is where most of this app's memory goes, so it is handled on purpose:

- **Closing or minimizing destroys the window.** The auto-clean, history and update threads live in Rust,
  so they keep working. Opening the window from the tray builds it again (it opens centered at the
  default size, and a clean that happened while it was closed shows up on the History page, not as a message).
- **WebView2 starts in a low-memory mode.** The flags are in `additionalBrowserArgs` in `tauri.conf.json`
  (one renderer process, GPU work inside the main process, a 32 MB JavaScript heap limit, no background
  networking). If a page ever crashes because of the heap limit, raise `--max-old-space-size`.
- **The app trims itself.** Every 20 seconds, and when the window closes, `EmptyWorkingSet` is called on the
  app and on every process it started, including the WebView2 ones.
- **Login start with `--minimized` never builds a window**, so WebView2 uses no memory until you open it.

---

## Settings

Everything lives in the interface and is saved automatically.

| Setting | Options | Default |
| --- | --- | --- |
| Auto clean | On / Off | Off |
| Trigger | Every 1–1440 minutes, or when RAM passes 50–99% | Every 30 minutes, 85% |
| Clean mode | Everything (except whitelist) / Blacklist only | Everything |
| Whitelist, blacklist, critical apps | Any apps, picked from running apps or typed in | Empty |
| Start with Windows | On / Off | On, and the welcome tour lets you change it |
| Theme | Auto / Light / Dark | Auto |
| Language | English / Español / Türkçe | Your Windows language |
| Check for updates automatically | On / Off | On |

When RAM is the trigger, there is a 60 second cooldown between cleans so it never loops.

Settings are stored in `%APPDATA%\com.muham.ram-cleaner\settings.json`, and the RAM history in
`history.json` next to it. Delete `settings.json` to reset everything (the welcome tour shows again), or
use **Clear history** on the History page.

---

## Build from source

### Requirements

- Windows 10 or 11
- [Rust](https://rustup.rs) (stable)
- Visual Studio Build Tools with the **Desktop development with C++** workload
- [Node.js](https://nodejs.org) (LTS)

### Run and package

```powershell
git clone https://github.com/Raldexx/ram-cleaner.git
cd ram-cleaner
npm install

npm run tauri dev      # development build, opens the app
npm run tauri build    # production build and installer
```

- The app asks for administrator rights, so open the terminal **as administrator** for `tauri dev`.
  Otherwise Windows refuses to start it (error 740).
- The installer is written to `src-tauri/target/release/bundle/nsis/`.
- Keep the project folder **outside OneDrive** or any other synced folder. Synced folders break Cargo's
  path cache.

### Releasing a new version (updates)

The app updates itself from GitHub Releases. Every update is signed, and the app refuses anything that
was not signed with your key. One-time setup:

1. Make a signing key (it is not the same thing as Windows code signing, and it is free):
   `npm run tauri signer generate -- -w $HOME/.tauri/ram-cleaner.key`
2. Copy the **public** key it prints into `src-tauri/tauri.conf.json`, in `plugins.updater.pubkey`.
3. In the GitHub repo, open *Settings, Secrets and variables, Actions* and add two secrets:
   `TAURI_SIGNING_PRIVATE_KEY` (the content of the `.key` file) and
   `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (the password you chose).
4. **Never lose or share the private key.** If it is lost, installed apps can no longer update.

For every release: raise the version number in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and
`package.json`, then push a tag such as `v0.2.1`. The workflow builds, signs and publishes the installer
together with `latest.json`, which is the file the app looks at.

Local `npm run tauri build` also needs the two secrets, as environment variables
(`TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`).

### Project layout

```
ram-cleaner/
├── src/                     Interface (no framework, no build step)
│   ├── index.html
│   ├── main.js              UI logic, talks to Rust through invoke()
│   ├── history.js           History page: line chart, heatmap, clean list
│   ├── updates.js           Check for updates, banner, install dialog
│   ├── i18n.js              Language engine: t(), number formats
│   ├── locales/             en.js, es.js, tr.js (one file per language)
│   └── styles.css           Themes, layout and animations
└── src-tauri/
    ├── src/
    │   ├── lib.rs           Commands, memory and process reading, tray, window events, updates
    │   ├── smart.rs         Settings, whitelist/blacklist rules, auto-clean thread
    │   ├── history.rs       RAM history: sampling, squeezing old data, saving (has unit tests)
    │   └── icons.rs         Extracts app icons from running processes
    ├── app.manifest         Requests administrator rights
    ├── build.rs             Embeds the manifest
    └── tauri.conf.json      Window settings (the window is built in code, "create": false), WebView2 flags, bundle and NSIS installer
```

---

## FAQ

**Is it safe? Will it close my apps?**
No. It only asks Windows to trim memory that apps are not using right now. Nothing is closed or paused.

**Why does the memory come back after a while?**
Trimmed pages go to Windows' standby list and return when an app needs them. See
[how it works](#what-cleaning-does-and-what-it-does-not).

**Why does it need administrator rights?**
Trimming the memory of other processes requires opening them with elevated permissions. The app asks
once through the normal Windows prompt.

**Should I clean while gaming?**
Add the game to the **critical apps** list. Cleaning then pauses while it runs and asks before doing
anything. Cleaning other apps makes them reload memory, which can cause a brief stutter.

**Does it send any data anywhere?**
No telemetry and nothing about you leaves your PC. The only network request is the update check: once a
day the app asks GitHub for the file `latest.json`. You can turn it off in **General**. The RAM history
stays on your PC.

**How do I add another language?**
Copy `src/locales/en.js` to a new file (for example `de.js`), translate the values, then add the language
to `src/i18n.js` (two lines) and to the `languages` list in `tauri.conf.json` for the installer. The
tray menu words are in `tray_texts` in `src-tauri/src/lib.rs`.

**How do I uninstall it?**
Turn off **Start with Windows** in the app first, then remove it from Windows Settings under Apps.

**It uses CPU in the tray.**
It should not. While the window is closed, only a few small Rust threads run: one wakes every few seconds
to check the auto-clean rules, one writes down RAM usage every 10 seconds for the History page, one trims the
app's own memory every 20 seconds, and one checks for updates once a day. If you see something different,
please open an issue with the process name from Task Manager.

---

## Ideas for later

- Code signing, to remove the SmartScreen warning

---

## Built with

- [Rust](https://www.rust-lang.org) and [Tauri 2](https://tauri.app)
- [windows-rs](https://github.com/microsoft/windows-rs) for the Win32 calls
- Plain HTML, CSS and JavaScript for the interface
