#!/bin/sh
# OpenBot installer for Nix users.
#
#   sh <(curl -fsSL https://raw.githubusercontent.com/mixutin/OpenBot/main/nix/install.sh)
#
# On NixOS it changes nothing: it prints the lines to add to your configuration
# (flake input + module), so the system configuration stays the single source of truth
# and `nixos-rebuild` / system.autoUpgrade keep OpenBot up to date.
# On other Linux distributions and macOS with Nix it installs OpenBot into your user
# profile with `nix profile add` (update later with `nix profile upgrade`).
#
# Options:
#   --server        install the server (`openbot` command) instead of the desktop app
#   --print         only print what would be done
#   --ref REF       flake reference to install (default: github:mixutin/OpenBot)
set -eu

REF="github:mixutin/OpenBot"
WHAT="desktop"
PRINT_ONLY=0

while [ $# -gt 0 ]; do
  case "$1" in
    --server) WHAT="server" ;;
    --desktop) WHAT="desktop" ;;
    --print) PRINT_ONLY=1 ;;
    --ref) shift; REF="${1:?--ref needs a value}" ;;
    -h|--help)
      echo "usage: install.sh [--desktop|--server] [--print] [--ref FLAKE-REF]"
      echo "NixOS: prints the configuration to add. Other systems with Nix: nix profile add."
      exit 0 ;;
    *) echo "install.sh: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

say() { printf '%s\n' "$*"; }
bold() { if [ -t 1 ]; then printf '\033[1m%s\033[0m\n' "$*"; else say "$*"; fi; }

print_nixos_snippet() {
  HOST=$(hostname 2>/dev/null || cat /proc/sys/kernel/hostname 2>/dev/null || echo HOSTNAME)
  RELEASE=$(sed -n 's/^VERSION_ID="\{0,1\}\([0-9.]*\)"\{0,1\}$/\1/p' /etc/os-release 2>/dev/null)
  case "$RELEASE" in [0-9][0-9].[0-9][0-9]) ;; *) RELEASE="26.11" ;; esac
  bold "OpenBot on NixOS"
  say ""
  say "NixOS is configured declaratively, so this script does not change your system."
  say "Add OpenBot to your configuration as below, then run: sudo nixos-rebuild switch"
  say ""
  if [ -f /etc/nixos/flake.nix ]; then
    bold "1. /etc/nixos/flake.nix: add the input and the module"
  else
    bold "1. Your configuration does not use flakes yet (/etc/nixos/flake.nix is missing)."
    say "   Create /etc/nixos/flake.nix next to configuration.nix like this, and enable flakes"
    say "   once with nix.settings.experimental-features = [ \"nix-command\" \"flakes\" ];"
  fi
  cat <<EOF

  {
    inputs = {
      nixpkgs.url = "github:NixOS/nixpkgs/nixos-$RELEASE";
      openbot.url = "github:mixutin/OpenBot";
      openbot.inputs.nixpkgs.follows = "nixpkgs";
    };

    outputs = { nixpkgs, openbot, ... }: {
      nixosConfigurations.$HOST = nixpkgs.lib.nixosSystem {
        modules = [
          ./configuration.nix
          openbot.nixosModules.default
        ];
      };
    };
  }

EOF
  bold "2. /etc/nixos/configuration.nix: turn it on (its first line needs { lib, ... }:)"
  if [ "$WHAT" = "server" ]; then
    cat <<'EOF'

  # Claude Code (used by OpenBot's agents) has an unfree license.
  nixpkgs.config.allowUnfreePredicate = pkg: builtins.elem (lib.getName pkg) [ "claude-code" ];

  services.openbot = {
    enable = true;
    mode = "enterprise";
    publicUrl = "https://chat.example.com";   # the address people will use
    environmentFile = "/etc/openbot.env";      # ANTHROPIC_API_KEY=... (chmod 400)
    docker.enable = true;                      # agents in containers; see docs/nixos.md
  };

EOF
  else
    cat <<'EOF'

  # Claude Code (used by OpenBot's agents) has an unfree license.
  nixpkgs.config.allowUnfreePredicate = pkg: builtins.elem (lib.getName pkg) [ "claude-code" ];

  programs.openbot.enable = true;   # the desktop app ("OpenBot" in your app launcher)

EOF
  fi
  bold "3. Automatic updates (optional)"
  cat <<'EOF'

  system.autoUpgrade = {
    enable = true;
    flake = "/etc/nixos";
    flags = [ "--update-input" "openbot" "-L" ];
    dates = "daily";
  };

EOF
  say "Full guide: https://github.com/mixutin/OpenBot/blob/main/docs/nixos.md"
}

if [ -e /etc/NIXOS ]; then
  print_nixos_snippet
  exit 0
fi

if ! command -v nix >/dev/null 2>&1; then
  say "Nix is not installed. Install it first, for example with the Determinate or the"
  say "official installer (https://nixos.org/download), open a new terminal, then run this"
  say "script again. Or download an installer for your system from"
  say "https://github.com/mixutin/OpenBot/releases"
  exit 1
fi

if [ "$WHAT" = "server" ]; then ATTR="openbot-server"; else ATTR="openbot-desktop"; fi
case "$(uname -s)" in
  Darwin)
    if [ "$WHAT" = "desktop" ]; then
      say "On macOS, install the desktop app from https://github.com/mixutin/OpenBot/releases"
      say "(the Nix flake provides the server there: install.sh --server)."
      exit 1
    fi
    ;;
esac

NIX="nix --extra-experimental-features nix-command --extra-experimental-features flakes"
# `nix profile add` is called `nix profile install` before Nix 2.27 or so.
if $NIX profile add --help >/dev/null 2>&1; then ADD="add"; else ADD="install"; fi

CMD="$NIX profile $ADD $REF#$ATTR"
bold "Installing OpenBot ($WHAT) into your Nix profile"
say "  $CMD"
if [ "$PRINT_ONLY" = 1 ]; then exit 0; fi
$CMD

say ""
if [ "$WHAT" = "server" ]; then
  say "Done. Start it with:  openbot start            (individual mode, this computer only)"
  say "                  or: openbot start --mode enterprise --host 0.0.0.0"
else
  say "Done. Start \"OpenBot\" from your app launcher, or run: openbot-desktop"
  say "(If it does not show up in the launcher, log out and in again so the launcher"
  say "picks up ~/.nix-profile/share/applications.)"
fi
say ""
say "Update later with:  nix profile upgrade $ATTR"
say "Remove with:        nix profile remove $ATTR"
