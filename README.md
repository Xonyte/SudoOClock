# Sudo O'Clock

Control [Claude Code](https://code.claude.com) from your Wear OS smartwatch.

Everything stays local: the watch talks directly to your computer over your home network. No account, no cloud,
no extra paid service.

From the watch you can:

- approve or deny permission requests, and tell Claude what to do instead
- answer Claude's questions
- read the last reply and type or dictate the next message, once Claude has finished or was stopped
- stop a session
- start a new session in one of your projects
- see what Claude is doing on the watch face, even with the app closed
- get an alert when Claude needs you or is done: the screen lights up right on the request

> **Language:** the app, the dialog on the computer and the command output are currently in Italian only. The labels
> you need are quoted below, and there is a [glossary](#italian-labels).

## Requirements

- A watch with **Wear OS 3 or later**
- A computer with [Claude Code](https://code.claude.com) and [Node.js](https://nodejs.org) (tested with Node 24)
  - **macOS**: tested
  - **Linux**: should work, but is untested; it also needs `curl`, `openssl`, `zenity` and `avahi-utils`
  - **Windows**: not supported
- The watch and the computer on the **same Wi-Fi network**
- `adb`, only to install the app on the watch

## Installation

### 1. Set up the computer

Download this repository (**Code > Download ZIP**, or `git clone`), open a terminal in its folder and run:

```sh
./sudoclock install
```

This copies the bridge (the small program the watch talks to) to `~/.claudewatch` and adds its hooks to
`~/.claude/settings.json`, after saving a backup. Your other hooks are left alone. If macOS asks whether `node` may
accept incoming connections, allow it.

### 2. Install the app on the watch

The app is not on the Play Store, so you install it from the computer over Wi-Fi. You only do this once.

1. **Get `adb`** on the computer. On macOS with [Homebrew](https://brew.sh):

   ```sh
   brew install --cask android-platform-tools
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
  it yourself. Run `adb uninstall local.claudewatch`, install again and pair the watch again.

</details>

### 3. Link the watch to the computer

1. Open **Sudo O'Clock** on the watch. If it asks for access to nearby devices, allow it: that is how it reaches your
   computer.
2. The watch finds the computer by itself, and a dialog appears on the computer. If **both screens show the same number**,
   click **Collega** (*Connect*). If they differ, click **Rifiuta** (*Refuse*).
3. Allow notifications on the watch to turn on **Avvisi** (*Alerts*).

That's it. From now on, just open Claude Code and the session shows up on the watch.

If the computer has no screen, run `./sudoclock pair` and enter the code on the watch. If the computer is not found, tap
**Scrivi l'indirizzo** (*Enter the address*).

## Commands

| Command | What it does |
| --- | --- |
| `./sudoclock status` | shows the bridge status, linked watches and sessions |
| `./sudoclock stop` / `start` | pauses / resumes |
| `./sudoclock pair` | shows a pairing code, for when the dialog cannot be shown |
| `./sudoclock unpair` | unlinks all watches (do this if you lose one) |
| `./sudoclock uninstall` | removes the hooks from Claude Code |

The bridge starts by itself when you open Claude Code. After restarting the computer, run `./sudoclock start` if you want
it running before you open a session.

## Updating and uninstalling

**To update**, download the new version of this repository and run `./sudoclock install` again. For the watch, reconnect
`adb` as above and run `adb install -r SudoOClock.apk` with the new APK.

**To uninstall**, run `./sudoclock uninstall` and remove the app from the watch. Delete `~/.claudewatch` as well to remove
the certificate, the linked watches and the settings backups.

## Good to know

- Only sessions opened after the installation show up.
- The watch follows one computer at a time. To switch, tap **Scollega dal computer** (*Unlink from the computer*).
- The computer must be awake and on the same Wi-Fi network as the watch.
- **Ferma** (*Stop*) takes effect at Claude's next action: it does not interrupt a command that is already running.
- New sessions start in the background (`claude --bg`); list them on the computer with `claude agents`. In Git projects
  they work in a separate worktree.
- A permission request becomes an alert after 4 seconds, so you have time to answer on the computer. You only get a "done"
  alert for work that took over 30 seconds or was started from the watch.
- In `auto` mode Claude Code approves almost everything by itself, so the watch mostly receives questions.

**Alerts and battery**

- Turn alerts back on after the watch restarts.
- While alerts are on and the computer is reachable, the app keeps Wi-Fi on, because Wear OS would otherwise turn it off
  with the screen. This uses some battery even when Claude is idle.
- With the app closed, the watch sleeps and wakes only for permission requests, questions and status changes.
- If the computer is unreachable, the watch turns Wi-Fi off and retries after 1, 2, 4 and 8 minutes, then every 10. Android
  may delay these attempts: when you get back home, alerts resume within 15-20 minutes. Opening the app reconnects right
  away.

## Security

- **Anyone holding the linked watch can make Claude run commands on your computer.** Keep a screen lock on the watch, and
  run `./sudoclock unpair` if you lose it.
- Traffic is encrypted (HTTPS), and the app only accepts the certificate it saw when it was linked. The number you compare
  while linking comes from that certificate, so a different number means something is wrong.
- The computer listens on port 8787, which requires the watch's token, and on a socket that only your user can open.

## Italian labels

| On screen | Meaning |
| --- | --- |
| Collega / Rifiuta | Connect / Refuse |
| Consenti / Nega | Allow / Deny |
| Nega e spiega | Deny and explain |
| Consenti sempre | Always allow |
| Confermi? / Sì, consenti / Indietro | Are you sure? / Yes, allow / Back |
| Nuova sessione | New session |
| Scrivi a Claude | Write to Claude |
| Ferma | Stop |
| Avvisi | Alerts |
| Aspetta te / Al lavoro / Pronto | Waiting for you / Working / Ready |
| Cerca / Scrivi l'indirizzo | Search / Enter the address |
| Scollega dal computer | Unlink from the computer |

## Development

- `bridge/hook.sh`: the Claude Code hook. `PermissionRequest` waits for the watch's answer while the normal prompt stays
  open on the computer. An `asyncRewake` hook stays waiting and wakes the session with your message.
- `bridge/server.mjs`: the bridge, plain Node.js with no dependencies.
- `watch/`: the watch app, in Kotlin with Compose for Wear OS.
- The project used to be called ClaudeWatch. Internal identifiers (`local.claudewatch`, `~/.claudewatch`,
  `_claudewatch._tcp`, `CLAUDEWATCH_*`) keep the old name, so that existing installations keep working.

Run the bridge tests:

```sh
node --test bridge/test/*.mjs
```

Build the app with JDK 21 and the Android SDK (platform 37). Set `ANDROID_HOME` to your SDK folder, or open `watch/` in
Android Studio:

```sh
cd watch
./gradlew assembleRelease
adb install app/build/outputs/apk/release/app-release.apk
```

Builds are signed with your own local debug key, so they cannot be installed over the APK from the releases page:
uninstall that one first. After changing anything in `bridge/`, run `./sudoclock install` again.

## License

[MIT](LICENSE)

This is an unofficial personal project, not affiliated with or endorsed by Anthropic or Google. Claude is a trademark of
Anthropic; Wear OS is a trademark of Google.
