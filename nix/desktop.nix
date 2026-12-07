# The OpenBot desktop app on nixpkgs' Electron.
#
# The Electron main process (apps/desktop/dist/main/index.js) comes from the
# withDesktop build of ./package.nix; it runs the bundled server in an Electron
# utilityProcess for individual mode or opens an organization's server URL.
# The app's own updater turns itself off when it runs from the Nix store
# (OPENBOT_NIX=1 makes that explicit): updates come from Nix.
{
  lib,
  stdenv,
  electron,
  makeWrapper,
  makeDesktopItem,
  copyDesktopItems,

  claude-code,
  # Sandbox for agents that run on this computer (Claude Code uses bubblewrap + socat on Linux).
  bubblewrap,
  socat,

  # The withDesktop build of ./package.nix.
  openbot,
  # Claude Code for agents that run on this computer (individual mode, local runtime).
  # nixpkgs' claude-code is unfree; see ./package.nix. null = find `claude` on PATH or
  # let OpenBot offer its own download (which needs nix-ld on NixOS).
  claudeCode ? if lib.meta.availableOn stdenv.hostPlatform claude-code then claude-code else null,
}:
let
  app = "${openbot}/lib/openbot/apps/desktop";
in
stdenv.mkDerivation {
  pname = "openbot-desktop";
  inherit (openbot) version;

  dontUnpack = true;
  dontBuild = true;

  nativeBuildInputs = [
    makeWrapper
    copyDesktopItems
  ];

  desktopItems = [
    (makeDesktopItem {
      name = "openbot";
      desktopName = "OpenBot";
      genericName = "AI workspace";
      comment = "Chat and work with teams of AI agents";
      exec = "openbot-desktop %U";
      icon = "openbot";
      categories = [
        "Office"
        "Chat"
        "Network"
      ];
      mimeTypes = [ "x-scheme-handler/openbot" ];
      startupWMClass = "OpenBot";
      terminal = false;
    })
  ];

  installPhase = ''
    runHook preInstall

    if [ ! -f ${app}/dist/main/index.js ]; then
      echo "openbot-desktop: ${app}/dist/main/index.js is missing" >&2
      exit 1
    fi

    makeWrapper ${lib.getExe electron} $out/bin/openbot-desktop \
      ${lib.optionalString stdenv.hostPlatform.isLinux "--suffix PATH : ${lib.makeBinPath [ bubblewrap socat ]}"} \
      --add-flags ${app} \
      --add-flags "\''${NIXOS_OZONE_WL:+\''${WAYLAND_DISPLAY:+--ozone-platform-hint=auto --enable-features=WaylandWindowDecorations --enable-wayland-ime=true}}" \
      --set OPENBOT_NIX 1 \
      --set-default OPENBOT_WEB_DIR ${openbot}/lib/openbot/apps/web/dist \
      ${lib.optionalString (
        claudeCode != null
      ) "--set-default OPENBOT_CLAUDE_PATH ${lib.getExe claudeCode}"}

    # Icons: build/icons/<size>.png from the desktop app, else build/icon.png.
    icons=${app}/build/icons
    if [ -d "$icons" ]; then
      for png in "$icons"/*x*.png; do
        size=$(basename "$png" .png)
        install -Dm644 "$png" "$out/share/icons/hicolor/$size/apps/openbot.png"
      done
    fi
    if [ -f ${app}/build/icon.png ]; then
      install -Dm644 ${app}/build/icon.png $out/share/pixmaps/openbot.png
      if [ ! -e $out/share/icons/hicolor/512x512/apps/openbot.png ]; then
        install -Dm644 ${app}/build/icon.png $out/share/icons/hicolor/512x512/apps/openbot.png
      fi
    fi

    runHook postInstall
  '';

  passthru = { inherit openbot electron claudeCode; };

  meta = openbot.meta // {
    description = "OpenBot desktop app: chat and work with teams of Claude-powered AI agents";
    mainProgram = "openbot-desktop";
    platforms = lib.platforms.linux;
  };
}
