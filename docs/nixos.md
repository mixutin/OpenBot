# OpenBot on NixOS (and Nix)

OpenBot ships a Nix flake at the root of this repository. It gives you:

| Output | What it is |
| --- | --- |
| `packages.<system>.openbot-desktop` (also `default` on Linux) | The desktop app on nixpkgs' Electron, with a `.desktop` entry and icon. Command: `openbot-desktop`. |
| `packages.<system>.openbot-server` | The server and the `openbot` command (`openbot start --mode individual\|enterprise`). |
| `nixosModules.default` | `programs.openbot` (installs the desktop app) and `services.openbot` (a hardened systemd service). |
| `overlays.default` | Adds `pkgs.openbot-server` and `pkgs.openbot-desktop` to your package set. |
| `apps.<system>.default`, `apps.<system>.server` | `nix run` targets for the desktop app and the server. |

Everything is built from source at the flake's revision, using the `package-lock.json`
hashes (nixpkgs' `importNpmLock`), on Node.js 24 from nixpkgs. Systems:
`x86_64-linux` and `aarch64-linux` (desktop app and server), `aarch64-darwin` (server only;
on a Mac, use the `.dmg` from [GitHub Releases](https://github.com/mixutin/OpenBot/releases)
for the desktop app).

The flake follows the current stable NixOS release (`nixos-26.11`).

- [Try it without installing](#try-it-without-installing)
- [Install on NixOS](#install-on-nixos)
- [Install with Nix on another Linux distribution](#install-with-nix-on-another-linux-distribution)
- [Claude Code and the unfree license](#claude-code-and-the-unfree-license)
- [A team server with services.openbot](#a-team-server-with-servicesopenbot)
- [Updates](#updates)
- [Uninstall](#uninstall)
- [Troubleshooting](#troubleshooting)
- [For contributors](#for-contributors)

## Try it without installing

```sh
nix run github:mixutin/OpenBot                       # the desktop app
nix run github:mixutin/OpenBot#server -- start       # the server, individual mode, prints a sign-in link
```

(If flakes are not enabled on your machine, add
`--extra-experimental-features 'nix-command flakes'` after `nix`.)

The first run builds OpenBot from source, which takes a few minutes; Node.js, Electron and
Claude Code come from the NixOS binary cache.

## Install on NixOS

The recommended way is to add the flake as an input of your system configuration. Your
configuration then decides which OpenBot version you run, `nixos-rebuild` installs it, and
`system.autoUpgrade` can keep it current.

The installer prints the exact snippet for your machine and changes nothing:

```sh
sh <(curl -fsSL https://raw.githubusercontent.com/mixutin/OpenBot/main/nix/install.sh)            # desktop app
sh <(curl -fsSL https://raw.githubusercontent.com/mixutin/OpenBot/main/nix/install.sh) --server   # team server
```

### 1. Add the flake input

`/etc/nixos/flake.nix` (replace `HOSTNAME` with your host name, as in `hostname`):

```nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
    openbot.url = "github:mixutin/OpenBot";
    # Build OpenBot with your nixpkgs instead of downloading a second copy.
    openbot.inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs = { nixpkgs, openbot, ... }: {
    nixosConfigurations.HOSTNAME = nixpkgs.lib.nixosSystem {
      modules = [
        ./configuration.nix
        openbot.nixosModules.default
      ];
    };
  };
}
```

If your configuration does not use flakes yet, this file is all you need next to your
existing `configuration.nix` and `hardware-configuration.nix` (enable flakes once with
`nix.settings.experimental-features = [ "nix-command" "flakes" ];` and a rebuild). Without
flakes you can still import the module, at the cost of reproducibility:
`imports = [ (builtins.getFlake "github:mixutin/OpenBot").nixosModules.default ];`
(needs the `flakes` experimental feature and `--impure`).

### 2. Turn on the desktop app

`/etc/nixos/configuration.nix`:

```nix
{ lib, ... }:
{
  # OpenBot's agents run Claude Code, which has an unfree license (see below).
  nixpkgs.config.allowUnfreePredicate = pkg: builtins.elem (lib.getName pkg) [ "claude-code" ];

  programs.openbot.enable = true;
}
```

```sh
sudo nixos-rebuild switch
```

"OpenBot" now appears in your app launcher (or run `openbot-desktop`). On first start
choose "On this computer" (individual mode: the app runs its own server on 127.0.0.1, no
account needed) or enter your organization's server address.

The packages are built with *your* nixpkgs, so Electron matches your system's graphics
drivers and your `nixpkgs.config` applies. Wayland: set
`environment.sessionVariables.NIXOS_OZONE_WL = "1";` to run natively on Wayland.

Individual mode agents run in Docker containers when Docker is available (strongest
isolation, a virtual desktop per agent) and otherwise in a sandboxed folder using Claude
Code's own sandbox (bubblewrap, included with nixpkgs' Claude Code). To give your own user
Docker: `virtualisation.docker.enable = true;` and add `"docker"` to your user's
`extraGroups` (that is root-equivalent; rootless Docker, `virtualisation.docker.rootless`,
is the safer choice for a desktop).

### Installing the package directly

Instead of the module you can add the package yourself:

```nix
environment.systemPackages = [ openbot.packages.${pkgs.stdenv.hostPlatform.system}.openbot-desktop ];
# or, with nixpkgs.overlays = [ openbot.overlays.default ];
environment.systemPackages = [ pkgs.openbot-desktop ];
```

`openbot.packages.*` are built with the flake's own pinned nixpkgs (which allows
Claude Code's license for you); the overlay and the module use yours.

## Install with Nix on another Linux distribution

With Nix installed (any distribution), install into your user profile:

```sh
sh <(curl -fsSL https://raw.githubusercontent.com/mixutin/OpenBot/main/nix/install.sh)
# which runs:
nix profile add github:mixutin/OpenBot#openbot-desktop     # Nix before 2.27: nix profile install
nix profile add github:mixutin/OpenBot#openbot-server      # or the server (`openbot` command)
```

Packages from the flake allow Claude Code's unfree license by themselves, so this needs
no configuration. The desktop entry lands in `~/.nix-profile/share/applications`; most
desktops pick it up after you log in again.

Electron from Nix on a non-NixOS distribution may need [nixGL](https://github.com/nix-community/nixGL)
for GPU acceleration. If the window stays blank, try `openbot-desktop --disable-gpu`, or use
the AppImage or `.deb` from GitHub Releases instead.

## Claude Code and the unfree license

OpenBot's agents are Claude Code sessions (through the Claude Agent SDK). OpenBot never
bundles the Claude Code binary (about 430 MB). The server looks for it in this order:

1. `OPENBOT_CLAUDE_PATH`
2. a copy it downloaded earlier into its data folder
3. `claude` on `PATH`
4. otherwise it offers to download the matching package from the npm registry

On NixOS a downloaded binary does not run (it expects a regular Linux file system layout),
so the Nix packages set `OPENBOT_CLAUDE_PATH` to nixpkgs' `claude-code`, which is patched
for NixOS, has its self-updater turned off, and brings the tools Claude Code's sandbox needs
(bubblewrap, socat, ripgrep).

`claude-code` has an unfree license, so Nix refuses to build it until you allow it:

```nix
# only Claude Code:
nixpkgs.config.allowUnfreePredicate = pkg: builtins.elem (lib.getName pkg) [ "claude-code" ];
# or everything unfree:
nixpkgs.config.allowUnfree = true;
```

Without it, evaluation stops with `Refusing to evaluate package 'claude-code-…' … because it
has an unfree license`.

To not use nixpkgs' Claude Code at all, set it to `null`; OpenBot then uses a `claude`
from `PATH` (or `OPENBOT_CLAUDE_PATH`, which always wins):

```nix
programs.openbot.claudeCode = null;
services.openbot.claudeCode = null;
# packages / overlay:
pkgs.openbot-server.override { claudeCode = null; }
pkgs.openbot-desktop.override { claudeCode = null; }
```

A team server whose agents all run in Docker does not need Claude Code on the host
(the agent image brings its own), so `services.openbot.claudeCode = null;` is a good choice
there if you would rather not allow the license on the server.

If you want OpenBot's own download to work on NixOS, enable `programs.nix-ld.enable = true;`.

## A team server with services.openbot

`services.openbot` runs the server as a systemd service for a team (enterprise mode by
default): people sign in with invite links and passwords, and the first person to open
the site creates the owner account.

```nix
{ config, lib, ... }:
{
  nixpkgs.config.allowUnfreePredicate = pkg: builtins.elem (lib.getName pkg) [ "claude-code" ];

  services.openbot = {
    enable = true;
    mode = "enterprise";                  # default
    publicUrl = "https://chat.example.com";
    # host = "127.0.0.1"; port = 7420;    # defaults: only reachable through the reverse proxy
    environmentFile = "/etc/openbot.env"; # ANTHROPIC_API_KEY=sk-ant-...
    docker.enable = true;                 # one container per agent (read the note below)
  };

  # HTTPS with an automatic Let's Encrypt certificate.
  services.caddy = {
    enable = true;
    virtualHosts."chat.example.com".extraConfig = ''
      reverse_proxy 127.0.0.1:${toString config.services.openbot.port}
    '';
  };
  networking.firewall.allowedTCPPorts = [ 80 443 ];
}
```

Create the secrets file outside the Nix store (the store is world-readable):

```sh
sudo install -m 400 -o root /dev/null /etc/openbot.env
sudoedit /etc/openbot.env        # ANTHROPIC_API_KEY=sk-ant-...
```

(Or manage it with agenix or sops-nix and point `environmentFile` at the decrypted path.
The key can also be entered in OpenBot's Settings page, where it is stored encrypted.)

Then `sudo nixos-rebuild switch` and open `https://chat.example.com` to create the owner.

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `services.openbot.enable` | `false` | Run the server. |
| `services.openbot.mode` | `"enterprise"` | `"enterprise"` (team, passwords) or `"individual"` (one person; the sign-in link is printed to the journal on every start). |
| `services.openbot.host` | `"127.0.0.1"` | Listen address. Use `"0.0.0.0"` to serve plain HTTP to the network. |
| `services.openbot.port` | `7420` | Listen port. |
| `services.openbot.publicUrl` | `null` | Public address (invite links, WebSocket origin check). Set it behind a reverse proxy. |
| `services.openbot.dataDir` | `"/var/lib/openbot"` | Database, server secret, agent folders. `.env` and `openbot.config.json` here are read on start. |
| `services.openbot.environmentFile` | `null` | systemd `EnvironmentFile` for secrets (`ANTHROPIC_API_KEY`, ...). |
| `services.openbot.environment` | `{ }` | Extra non-secret variables, e.g. `OPENBOT_LOG_LEVEL = "debug";`. |
| `services.openbot.openFirewall` | `false` | Open `port` in the firewall. |
| `services.openbot.docker.enable` | `false` | Enable Docker and add the `openbot` user to the `docker` group. |
| `services.openbot.claudeCode` | `pkgs.claude-code` | Claude Code for agents on the host, or `null`. |
| `services.openbot.package` | built from the flake | The server package. |
| `programs.openbot.enable` | `false` | Install the desktop app. |
| `programs.openbot.claudeCode` | `pkgs.claude-code` | Claude Code for the desktop app, or `null`. |
| `programs.openbot.package` | built from the flake | The desktop app package. |

### Docker and security

With `docker.enable = true` each agent gets its own container with a virtual desktop,
and nothing it does touches the host. That is the recommended setup for a team server.
Be aware that **the `docker` group is equivalent to root**: whoever can talk to the Docker
daemon can start a privileged container that mounts the host's file system. Enabling
this option means that someone who takes over the OpenBot server process can take over the
machine. The agents themselves run in unprivileged containers without the Docker socket.
If that is not acceptable, give OpenBot a dedicated VM, or run rootless Docker or Podman
and point `DOCKER_HOST` at its socket with `services.openbot.environment`.

### What the service looks like

- A dedicated system user and group `openbot` (not `DynamicUser`, because the `docker`
  group must be a supplementary group of a stable user).
- `StateDirectory=openbot` (`/var/lib/openbot`, mode 0750), `WorkingDirectory` and `HOME`
  set to the data folder.
- Hardening: `ProtectSystem=strict` with `ReadWritePaths` for the data folder,
  `ProtectHome`, `PrivateTmp`, `PrivateDevices`, `NoNewPrivileges`, no capabilities
  (`CAP_NET_BIND_SERVICE` only for ports below 1024), protected kernel, clock, cgroups
  and `/proc`, restricted address families, and in enterprise mode a `@system-service`
  syscall filter. `MemoryDenyWriteExecute` is off because V8's JIT needs it.
- `Restart=on-failure`.

### Day-to-day

```sh
journalctl -u openbot -f                                    # logs
sudo openbot-admin doctor                                   # check the setup
sudo openbot-admin invite --role admin                      # print an invite link
sudo openbot-admin create-owner --email you@example.com --name "You"   # recovery
sudo openbot-admin reset-password --email you@example.com
```

`openbot-admin` runs the `openbot` command as the service user on the service's data
folder; it works while the service is running.

Back up `/var/lib/openbot` (stop the service first, or use SQLite's online backup).

## Updates

The desktop app's built-in updater is turned off when it runs from the Nix store: Nix
manages updates, so you can always roll back. Where OpenBot comes from depends on how
you installed it.

### NixOS: update the flake input

By hand:

```sh
cd /etc/nixos
sudo nix flake update openbot      # move the openbot input to the newest commit
sudo nixos-rebuild switch
```

Automatically, with `system.autoUpgrade` (a systemd timer that rebuilds your system):

```nix
system.autoUpgrade = {
  enable = true;
  flake = "/etc/nixos";            # or "/etc/nixos#HOSTNAME"
  flags = [ "--update-input" "openbot" "-L" ];
  dates = "daily";
  randomizedDelaySec = "45min";
};
```

`--update-input openbot` refreshes only OpenBot (it rewrites `/etc/nixos/flake.lock`);
add `"--update-input" "nixpkgs"` to update NixOS at the same time. Nix marks
`--update-input` as deprecated in favor of `nix flake update`, but `nixos-rebuild` (checked
with NixOS 26.11) still accepts it. If you prefer to avoid it, use the non-deprecated
command before each upgrade instead:

```nix
system.autoUpgrade = {
  enable = true;
  flake = "/etc/nixos";
  dates = "daily";
};
systemd.services.nixos-upgrade.preStart = ''
  ${config.nix.package}/bin/nix flake update openbot --flake /etc/nixos
'';
```

If your configuration lives in a Git repository you push to, commit the lock file
change instead (`--commit-lock-file`), or run `nix flake update openbot` in CI and let
the machines follow the repository (`flake = "github:you/your-config";`).

After an update, `systemctl status openbot` shows the restarted service. If a new
version misbehaves: `sudo nixos-rebuild switch --rollback`.

To stay on a specific version, pin the input: `openbot.url = "github:mixutin/OpenBot/<commit or tag>";`.

### nix profile

```sh
nix profile upgrade openbot-desktop      # or openbot-server; `nix profile list` shows the names
```

To do that automatically, a systemd user timer:

```ini
# ~/.config/systemd/user/openbot-upgrade.service
[Unit]
Description=Upgrade OpenBot (nix profile)

[Service]
Type=oneshot
ExecStart=/bin/sh -lc 'nix profile upgrade openbot-desktop'
```

```ini
# ~/.config/systemd/user/openbot-upgrade.timer
[Unit]
Description=Upgrade OpenBot daily

[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
```

```sh
systemctl --user daemon-reload && systemctl --user enable --now openbot-upgrade.timer
```

Roll back with `nix profile rollback`.

## Uninstall

NixOS:

1. Remove `programs.openbot.enable`, `services.openbot` and the `openbot` input/module lines
   from your configuration, then `sudo nixos-rebuild switch`. NixOS removes the `openbot`
   system user and group with the service.
2. Delete the data if you no longer need it:
   - server: `sudo rm -rf /var/lib/openbot` (and the agent containers/volumes:
     `docker ps -a --filter name=openbot`, `docker volume ls --filter name=openbot`)
   - desktop app: `~/.config/OpenBot`
3. Free the disk space: `sudo nix-collect-garbage -d` (this also deletes old system generations).

nix profile:

```sh
nix profile remove openbot-desktop       # or openbot-server
rm -rf ~/.config/OpenBot                 # desktop app data, if you want it gone
nix-collect-garbage
```

## Troubleshooting

- **`Refusing to evaluate package 'claude-code-…' … because it has an unfree license`**: allow `claude-code`
  (see [above](#claude-code-and-the-unfree-license)) or set `claudeCode = null`.
- **Agents say Claude Code was not found**: with `claudeCode = null` and no `claude` on
  `PATH`, set `OPENBOT_CLAUDE_PATH` (for the service: `services.openbot.environment`).
- **Docker runtime unavailable**: `services.openbot.docker.enable = true;`, then check
  `systemctl status docker` and `sudo -u openbot docker info`.
- **Blank window or GPU errors in the desktop app**: run `openbot-desktop --disable-gpu`;
  on Wayland set `NIXOS_OZONE_WL=1`. Building with your own nixpkgs (the module or the
  overlay, with `openbot.inputs.nixpkgs.follows = "nixpkgs"`) keeps Electron in step with
  your graphics drivers.
- **Build fails with `npm ERR! code ENOTCACHED`**: `package-lock.json` and `package.json`
  are out of sync in that commit; run `npm install` and commit the lock file.

## For contributors

```sh
nix build .#openbot-server -L          # build the server
nix build .#openbot-desktop -L         # build the desktop app
nix flake check                        # formatting + module evaluation checks (no VM)
nix build .#nixosTests.service -L      # NixOS VM test of services.openbot (needs KVM)
nix fmt                                # format the Nix files (nixfmt)
nix develop                            # Node.js 24, nixfmt, OPENBOT_CLAUDE_PATH=nixpkgs claude-code
```

Files: `flake.nix`, `nix/package.nix` (build), `nix/desktop.nix` (Electron wrapper),
`nix/lockfile.nix` (drops Claude Code binaries and other platforms' optional packages from
the lock before `importNpmLock` fetches it), `nix/module.nix` (NixOS module),
`nix/overlay.nix`, `nix/source.nix` (source filter), `nix/tests/`, `nix/install.sh`.

There is no hash to update when dependencies change: `importNpmLock` reads the integrity
hashes in `package-lock.json`. Update nixpkgs with `nix flake update nixpkgs`.

Inside a flake only files tracked by Git are visible: `git add` new files before
`nix build`.
