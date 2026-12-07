# OpenBot, built from source with nixpkgs' importNpmLock (no npmDepsHash to maintain:
# every dependency is fetched with the integrity hash from package-lock.json).
#
#   $out/lib/openbot/               the monorepo's runtime files
#     node_modules/                 production dependencies only, no Claude Code binaries
#     packages/shared/dist
#     apps/server/dist              the server and the `openbot` CLI
#     apps/web/dist                 the web app the server serves
#     apps/desktop/dist             the Electron main process (withDesktop = true)
#   $out/bin/openbot                node --disable-warning=ExperimentalWarning .../apps/server/dist/cli/index.js
#
# openbot-desktop (./desktop.nix) wraps nixpkgs' electron around the withDesktop build.
{
  lib,
  stdenv,
  importNpmLock,
  nodejs_24,
  makeWrapper,
  removeReferencesTo,
  cctools,
  claude-code,
  # Sandbox for agents that run on this computer (Claude Code uses bubblewrap + socat on Linux).
  bubblewrap,
  socat,

  # The source tree (./source.nix) and the version to report.
  src,
  version,

  # Also build apps/desktop (the Electron main process).
  withDesktop ? false,

  # Claude Code binary the server uses for agents that run on this machine.
  # nixpkgs' claude-code is unfree: allow it with
  #   nixpkgs.config.allowUnfreePredicate = p: builtins.elem (lib.getName p) [ "claude-code" ];
  # or pass `claudeCode = null` to use a `claude` from PATH (OPENBOT_CLAUDE_PATH also wins at run time).
  claudeCode ? if lib.meta.availableOn stdenv.hostPlatform claude-code then claude-code else null,
  nodejs ? nodejs_24,
}:
let
  lockfile = import ./lockfile.nix { inherit lib; };

  packageJSON = lib.importJSON "${src}/package.json";
  packageLock = lockfile.filterLock stdenv.hostPlatform (lib.importJSON "${src}/package-lock.json");

  workspaces = [
    "packages/shared"
    "apps/server"
    "apps/web"
  ]
  ++ lib.optional withDesktop "apps/desktop";
in
stdenv.mkDerivation (finalAttrs: {
  pname = if withDesktop then "openbot-with-desktop" else "openbot-server";
  inherit version src;

  npmDeps = importNpmLock {
    npmRoot = "${src}";
    package = packageJSON;
    inherit packageLock;
    pname = "openbot";
    inherit version;
  };

  nativeBuildInputs = [
    nodejs
    nodejs.passthru.python # node-gyp, for optional native helpers (ssh2's cpu-features)
    importNpmLock.npmConfigHook
    makeWrapper
    removeReferencesTo
  ]
  # node-gyp needs libtool on macOS.
  ++ lib.optionals stdenv.hostPlatform.isDarwin [ cctools ];

  env = {
    # The electron npm package is only needed for its type declarations here;
    # the desktop app runs on nixpkgs' electron.
    ELECTRON_SKIP_BINARY_DOWNLOAD = "1";
    npm_config_audit = "false";
    npm_config_update_notifier = "false";
  };

  # npm installs the workspace packages (@openbot/*) as links to copies in the Nix
  # store; point them back at the workspace folders so the builds see each other.
  preBuild = ''
    for ws in packages/shared apps/server apps/web apps/desktop; do
      [ -f "$ws/package.json" ] || continue
      name=$(node -p "require('./$ws/package.json').name")
      rm -rf "node_modules/$name"
      ln -s "../../$ws" "node_modules/$name"
    done
  '';

  buildPhase = ''
    runHook preBuild

    npm run build -w @openbot/shared
    npm run build -w @openbot/web
    npm run build -w @openbot/server
    ${lib.optionalString withDesktop ''
      if [ ! -f apps/desktop/package.json ]; then
        echo "apps/desktop is missing from this source tree; build openbot-server instead." >&2
        exit 1
      fi
      npm run build -w @openbot/desktop
    ''}

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    # Production dependencies only (drops vite, typescript, electron-builder, the electron
    # npm package, ...). Offline: npm only deletes here.
    npm prune --omit=dev --ignore-scripts --no-audit --no-fund
    # Never ship Claude Code's native binary packages (they are not in the filtered lock,
    # this is a safety net).
    find node_modules -path '*/node_modules/@anthropic-ai/claude-agent-sdk-*' -prune -exec rm -rf {} +
    # node-gyp (ssh2's optional crypto binding, cpu-features) leaves object files, Makefiles
    # and paths to the Node.js headers and Python behind; keep only the .node modules.
    find node_modules -type d -path '*/build/Release' | while read -r release; do
      find "$(dirname "$release")" -mindepth 1 -maxdepth 1 ! -name Release -exec rm -rf {} +
      find "$release" -mindepth 1 -maxdepth 1 ! -name '*.node' -exec rm -rf {} +
    done
    find node_modules -name '*.node' -type f -exec remove-references-to \
      -t "$npm_config_nodedir" -t ${nodejs.passthru.python} {} +

    lib=$out/lib/openbot
    mkdir -p $lib
    cp package.json $lib/
    cp -r node_modules $lib/
    for ws in ${lib.concatStringsSep " " workspaces}; do
      mkdir -p $lib/$ws
      cp $ws/package.json $lib/$ws/
      cp -r $ws/dist $lib/$ws/
      if [ -d $ws/node_modules ]; then cp -r $ws/node_modules $lib/$ws/; fi
    done
    if [ -f apps/server/openbot.config.example.json ]; then
      cp apps/server/openbot.config.example.json $lib/apps/server/
    fi
    ${lib.optionalString withDesktop ''
      # Static pages and icons are copied into dist by the desktop build; keep the
      # icon set for the .desktop entry too.
      if [ -d apps/desktop/build ]; then
        mkdir -p $lib/apps/desktop/build
        cp -r apps/desktop/build/icon.png apps/desktop/build/icons $lib/apps/desktop/build/ 2>/dev/null || true
      fi
    ''}

    # Links to workspaces that are not part of this output would dangle.
    for link in $lib/node_modules/@openbot/*; do
      [ -e "$link" ] || rm -f "$link"
    done

    makeWrapper ${lib.getExe nodejs} $out/bin/openbot \
      ${lib.optionalString stdenv.hostPlatform.isLinux "--suffix PATH : ${lib.makeBinPath [ bubblewrap socat ]}"} \
      --add-flags "--disable-warning=ExperimentalWarning" \
      --add-flags "$lib/apps/server/dist/cli/index.js" \
      --set-default OPENBOT_WEB_DIR "$lib/apps/web/dist" \
      ${lib.optionalString (
        claudeCode != null
      ) ''--set-default OPENBOT_CLAUDE_PATH "${lib.getExe claudeCode}"''}

    runHook postInstall
  '';

  # The npm tree is plain JavaScript plus a few prebuilt helpers; nothing to strip.
  dontStrip = true;

  passthru = {
    inherit nodejs claudeCode;
    inherit (finalAttrs) npmDeps;
  };

  meta = {
    description = "Workspace where people and teams of Claude-powered AI agents chat and work together";
    homepage = "https://github.com/mixutin/OpenBot";
    license = lib.licenses.mit;
    mainProgram = "openbot";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
})
