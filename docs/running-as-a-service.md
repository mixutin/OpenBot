# Running OpenBot all the time

`openbot start` runs in the foreground. To keep the bot up after you log out
or reboot, run it as a background service. Pick your operating system below.

In every case, put your tokens in a `.env` file in the folder the service
starts in (or pass `--env-file`), and run `openbot doctor` there first.

The examples assume you installed OpenBot from a clone of this repository in
the folder shown and ran `npm ci && npm run build`. Adjust paths to match.

## Linux (systemd)

Create `/etc/systemd/system/openbot.service`:

```ini
[Unit]
Description=OpenBot chat bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=openbot
WorkingDirectory=/opt/openbot
ExecStart=/usr/bin/node /opt/openbot/dist/cli/index.js start
Restart=on-failure
RestartSec=5
# OpenBot keeps its data in ~/.local/share/openbot of the service user,
# or wherever OPENBOT_DATA_DIR points.
Environment=OPENBOT_LOG_LEVEL=info

[Install]
WantedBy=multi-user.target
```

Then:

```sh
sudo useradd --system --create-home openbot   # a dedicated, unprivileged user
sudo systemctl daemon-reload
sudo systemctl enable --now openbot
journalctl -u openbot -f                       # follow the logs
```

Don't run OpenBot as root.

## macOS (launchd)

Create `~/Library/LaunchAgents/dev.openbot.plist` (replace `YOU` and the paths;
`which node` shows where Node is installed):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.openbot</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/Users/YOU/openbot/dist/cli/index.js</string>
    <string>start</string>
  </array>
  <key>WorkingDirectory</key><string>/Users/YOU/openbot</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/YOU/Library/Logs/openbot.log</string>
  <key>StandardErrorPath</key><string>/Users/YOU/Library/Logs/openbot.log</string>
</dict>
</plist>
```

Then:

```sh
launchctl load ~/Library/LaunchAgents/dev.openbot.plist
tail -f ~/Library/Logs/openbot.log
```

To stop it: `launchctl unload ~/Library/LaunchAgents/dev.openbot.plist`.

## Windows (Task Scheduler)

In PowerShell, from the OpenBot folder:

```powershell
$node = (Get-Command node).Source
$dir  = (Get-Location).Path
$action  = New-ScheduledTaskAction -Execute $node -Argument "`"$dir\dist\cli\index.js`" start" -WorkingDirectory $dir
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit 0
Register-ScheduledTask -TaskName "OpenBot" -Action $action -Trigger $trigger -Settings $settings
Start-ScheduledTask -TaskName "OpenBot"
```

To stop and remove it:

```powershell
Stop-ScheduledTask -TaskName "OpenBot"
Unregister-ScheduledTask -TaskName "OpenBot" -Confirm:$false
```

If you'd rather run it as a real Windows service that starts before anyone logs
in, wrap the same command with a service manager such as
[NSSM](https://nssm.cc/) or [WinSW](https://github.com/winsw/winsw).

On Windows, OpenBot keeps its data in `%LOCALAPPDATA%\OpenBot`.
