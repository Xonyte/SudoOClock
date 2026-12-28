# Sudo O'Clock

Control your coding agents from your Wear OS smartwatch: [Claude Code](https://code.claude.com) and
[Codex](https://developers.openai.com/codex), even at the same time.

The watch talks directly to your computer over your home network. Sudo O'Clock needs no account or API key.
The Codex integration only monitors local sessions and handles hook events. It never submits a prompt or starts a model
request. The agent you run on your computer still uses its own provider and plan.

From the watch you can:

- choose which agents to follow, and connect them
- pick an agent to see only its open sessions (with a single agent connected, they are on the first screen)
- approve or deny permission requests, and tell the agent what to do instead
- answer Claude Code questions
- read the last reply and, in Claude Code, type or dictate the next message
- stop a session
- start a new Claude Code session in one of your projects
- see what the agent is doing on the watch face, even with the app closed
- get an alert when an agent needs you or is done: the screen lights up right on the request
- pick a color theme: Clay, Ocean, Violet, Rose or Mono

Available in English and Italian: the app follows the language of the watch, while the dialog and the commands on the
computer follow the language of the system.

## Requirements

- A watch with **Wear OS 3 or later**
- A computer with [Node.js](https://nodejs.org) (tested with Node 24) and at least one agent: Claude Code or Codex
  (tested with Codex CLI 0.172). For already-open Codex sessions, use Node 24 and `lsof` (included on macOS).
  - **macOS**: tested
  - **Linux**: should work, but is untested; it also needs `curl`, `openssl`, `zenity` and `avahi-utils`
  - **Windows 10 and 11**: tested on Windows 11 with Claude Code. Codex is untested there, and shows only the sessions seen through hooks
- The watch and the computer on the **same Wi-Fi network**
- `adb`, only to install the app on the watch

## Installation

### 1. Set up the computer

Download this repository (**Code > Download ZIP**, or `git clone`), open a terminal in its folder and run:

```sh
./sudoclock install
```

On Windows, use PowerShell and write `.\sudoclock` instead of `./sudoclock`, here and in all the commands below.

This copies the bridge (the small program the watch talks to) to `~/.sudoclock` and adds its hooks to
`~/.claude/settings.json`, after saving a backup. Your other hooks are left alone. Codex is connected later, from the watch. If macOS asks whether `node` may
accept incoming connections, allow it. Windows Firewall asks the same about Node.js: allow it on **private networks** (it takes
an administrator), and check that your Wi-Fi or Ethernet is set as a private network. Without it the watch cannot connect.

### 2. Install the app on the watch

The app is not on the Play Store, so you install it from the computer over Wi-Fi. You only do this once.

1. **Get `adb`** on the computer. On macOS with [Homebrew](https://brew.sh):

   ```sh
   brew install --cask android-platform-tools
   ```

   On Windows:

   ```powershell
   winget install Google.PlatformTools
   ```

   Otherwise, download Google's [SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools).

2. **Download `SudoOClock.apk`** from the [latest release](../../releases/latest).

3. **Turn on developer options on the watch.** Open **Settings > System > About** and tap **Build number** 7 times.
   Menu names vary by brand: on some watches it is under **About watch > Software information**, and you tap
   **Software version** instead.

4. **Turn on debugging on the watch.** In **Settings > Developer options**, turn on **ADB debugging**, then
   **Wireless debugging**.

5. **Pair the watch with `adb`.** In **Wireless debugging**, tap **Pair new device**. The watch shows an IP address with
   a port, and a code. On the computer, run this and enter the code when asked:

   ```sh
   adb pair IP:PORT
   ```

6. **Connect.** Go back to the main **Wireless debugging** screen. It shows the same IP address with a **different port**:

   ```sh
   adb connect IP:PORT
   ```

7. **Install the app**, from the folder where you downloaded the APK:

   ```sh
   adb install SudoOClock.apk
   ```

   It should print `Success`, and Sudo O'Clock appears among the watch's apps.

8. **Turn Wireless debugging off again**: it drains the battery.

<details>
<summary>Something went wrong?</summary>

- **`adb pair` or `adb connect` fails**: check that both devices are on the same Wi-Fi network, and that you used the
  port shown on the right screen. The ports change every time you turn Wireless debugging on.
- **`more than one device/emulator`**: run `adb devices`, then `adb -s IP:PORT install SudoOClock.apk`.
- **`INSTALL_FAILED_UPDATE_INCOMPATIBLE`**: the installed copy was signed with another key, for example because you built
  it yourself. Run `adb uninstall local.sudoclock`, install again and pair the watch again.
- **Sudo O'Clock appears twice**: one is version 1.6 or earlier. See [Updating](#updating-and-uninstalling).

</details>

### 3. Link the watch to the computer

1. Open **Sudo O'Clock** on the watch. If it asks for access to nearby devices, allow it: that is how it reaches your
   computer.
2. The watch finds the computer by itself, and a dialog appears on the computer. If **both screens show the same number**,
   click **Connect** (**Yes** on Windows). If they differ, click **Decline** (**No**).
3. Allow notifications on the watch to turn on **Alerts**.

That's it. From now on, just open Claude Code and the session shows up on the watch.

### 4. Connect Codex (optional)

1. On the watch, open **Agents** and turn on **Codex**, or run `./sudoclock connect codex`. This adds the hooks to
   `~/.codex/hooks.json`, after saving a backup.
2. Within about 10 seconds the watch lists sessions currently loaded by local Codex processes, including sessions
   opened before the bridge started. Each entry shows the session title, project and status.
3. For live activity, replies and permission requests, open **Settings → Hooks** in Codex Desktop or type `/hooks`
   in the CLI and review the [hooks](https://developers.openai.com/codex/hooks/) added by Sudo O'Clock.
   If a running session has not picked them up, reopen it after approval.

If the computer has no screen, run `./sudoclock pair` and enter the code on the watch. If the computer is not found, tap
**Enter address**.

## Commands

| Command | What it does |
| --- | --- |
| `./sudoclock status` | shows the bridge status, linked watches and sessions |
| `./sudoclock agents` | shows the agents and whether they are connected |
| `./sudoclock connect` / `disconnect` `claude` or `codex` | connects / disconnects an agent, like **Agents** on the watch |
| `./sudoclock stop` / `start` | pauses / resumes |
| `./sudoclock pair` | shows a pairing code, for when the dialog cannot be shown |
| `./sudoclock unpair` | unlinks all watches (do this if you lose one) |
| `./sudoclock uninstall` | removes the hooks from every agent |

The bridge starts by itself when you open a connected agent. After restarting the computer, run `./sudoclock start` if you want
it running before you open a session.

## Updating and uninstalling

**To update**, download the new version of this repository and run `./sudoclock install` again. For the watch, reconnect
`adb` as above and run `adb install -r SudoOClock.apk` with the new APK.

**From version 1.6 or earlier**, the app has a new internal name, so the watch sees it as a different app:

1. Run `./sudoclock install`. It moves the hooks to the new copy and stops the old one.
2. Remove the old app with `adb uninstall local.claudewatch`, install the new APK and link the watch again.
3. If you use Codex, approve the hooks again with `/hooks`.
4. Delete `~/.claudewatch`: it is no longer used. It also holds the old backups of your settings.

**To uninstall**, run `./sudoclock uninstall` and remove the app from the watch. Delete `~/.sudoclock` as well to remove
the certificate, the linked watches and the settings backups.

## Good to know

- Claude Code sessions appear when they send a hook event after connection.
- The watch follows one computer at a time. To switch, tap **Unlink computer**.
- The computer must be awake and on the same Wi-Fi network as the watch.
- **Stop** takes effect at the agent's next action: it does not interrupt a command that is already running.
- New Claude Code sessions start in the background (`claude --bg`); list them on the computer with `claude agents`. In Git projects
  they work in a separate worktree.
- When Claude Code ends its turn but subagents still work in the background, the session stays "working" and the "done"
  alert comes at the real end. A request made by a subagent starts with its name, for example `Explore: npm test`.
- A permission request becomes an alert after 4 seconds, so you have time to answer on the computer. You only get a "done"
  alert for work that took over 30 seconds or was started from the watch.
- In `auto` mode Claude Code approves almost everything by itself, so the watch mostly receives questions.

**Codex**

- Codex shows its own prompt only after its hooks have answered. So a request waits for the watch while nobody is at the
  computer, and goes back to the computer as soon as you move the mouse or press a key. Over SSH, or on Linux without
  `xprintidle`, it goes back after 30 seconds.
- If another tool also hooks into Codex's permission requests, Codex waits for that one too before acting on your answer.
- Start sessions, send messages and answer questions in Codex on the computer. The watch can approve or deny individual
  permission requests. **Stop** asks Codex to finish by denying subsequent tool calls when the hooks are active.
- The bridge checks every 10 seconds for thread locks or session files held open by Codex under `CODEX_HOME`.
  It reads title, folder and turn status from local SQLite metadata for those IDs only. Loaded sessions can remain
  visible while idle. Closed sessions disappear after two missed checks or a session-end event.
- This discovery method depends on local Codex file formats. If process information or metadata is unavailable,
  the watch may show fewer details or only sessions seen through hooks. Remote and cloud sessions are not scanned.

**Alerts and battery**

- Turn alerts back on after the watch restarts.
- While alerts are on and the computer is reachable, the app keeps Wi-Fi on, because Wear OS would otherwise turn it off
  with the screen. This uses some battery even when Claude is idle.
- With the app closed, the watch sleeps and wakes only for permission requests, questions and status changes.
- If the computer is unreachable, the watch turns Wi-Fi off and retries after 1, 2, 4 and 8 minutes, then every 10. Android
  may delay these attempts: when you get back home, alerts resume within 15-20 minutes. Opening the app reconnects right
  away.

## Security

- **Anyone holding the linked watch can make your agents run commands on your computer.** Keep a screen lock on the watch, and
  run `./sudoclock unpair` if you lose it.
- Traffic is encrypted (HTTPS), and the app only accepts the certificate it saw when it was linked. The number you compare
  while linking comes from that certificate, so a different number means something is wrong.
- The computer listens on port 8787, which requires the watch's token, and on a socket that only your user can open (on Windows,
  a named pipe that other standard users cannot write to).

## Development

- `bridge/hook.sh`: the hook, the same for every agent. In Claude Code, `PermissionRequest` waits for the watch's answer
  while the normal prompt stays open on the computer. An `asyncRewake` hook stays waiting and wakes the session with your message.
- `bridge/hook.mjs`: the same hook for Windows, which has no `sh`. Change the two together.
- `bridge/windows.mjs`: everything Windows does in its own way (pipe, dialog, mDNS, certificate, idle time).
- `bridge/server.mjs`: the bridge, plain Node.js with no dependencies.
- `bridge/agents.mjs`: the supported agents, with their hooks. Start here to add one.
- `bridge/codex.mjs` discovers loaded local sessions. It uses Codex's local app-server over stdio only to check hook trust.
- `bridge/text.mjs`: the bridge's texts in English and Italian. The app's are in `watch/app/src/main/res/values*/strings.xml`.
- `watch/`: the watch app, in Kotlin with Compose for Wear OS.
- The old name survives only in `bridge/agents.mjs`, where `install` looks for a copy of version 1.6 or earlier to replace.

Run the bridge tests:

```sh
node --test bridge/test/*.mjs
```

Build the app with JDK 17 or 21 and the Android SDK (platform 37). Set `ANDROID_HOME` to your SDK folder, or open `watch/` in
Android Studio:

```sh
cd watch
./gradlew assembleRelease
adb install app/build/outputs/apk/release/app-release.apk
```

On Windows, use `.\gradlew` instead of `./gradlew`.

Builds are signed with your own local debug key, so they cannot be installed over the APK from the releases page:
uninstall that one first. To build on several computers with the same key, copy `~/.android/debug.keystore` from one of them to
`watch/debug.keystore` on the others: Git ignores it. After changing anything in `bridge/`, run `./sudoclock install` again.

## License

[MIT](LICENSE)

This is an unofficial personal project, not affiliated with or endorsed by Anthropic, OpenAI or Google. Claude is a trademark of
Anthropic; Codex is a trademark of OpenAI; Wear OS is a trademark of Google.
