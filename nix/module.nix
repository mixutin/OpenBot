# NixOS module: services.openbot (the server) and programs.openbot (the desktop app).
#
# Packages are built from this flake's source with *your* nixpkgs (pkgs), so Electron
# matches your system's graphics stack and your nixpkgs.config applies, including the
# unfree license of Claude Code (allow "claude-code", or set claudeCode = null).
{ src, version }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.openbot;
  desktopCfg = config.programs.openbot;

  inherit (lib)
    literalExpression
    mkEnableOption
    mkIf
    mkMerge
    mkOption
    optional
    optionals
    types
    ;

  defaultDataDir = "/var/lib/openbot";

  claudeCodeDefault =
    if lib.meta.availableOn pkgs.stdenv.hostPlatform pkgs.claude-code then pkgs.claude-code else null;

  claudeCodeOption =
    what:
    mkOption {
      type = types.nullOr types.package;
      default = claudeCodeDefault;
      defaultText = literalExpression "pkgs.claude-code";
      example = literalExpression "null";
      description = ''
        Claude Code executable that ${what} uses for agents that run on this machine
        (OpenBot sets `OPENBOT_CLAUDE_PATH` to it).

        nixpkgs' `claude-code` is unfree. Allow it with
        `nixpkgs.config.allowUnfreePredicate = pkg: builtins.elem (lib.getName pkg) [ "claude-code" ];`
        (or `nixpkgs.config.allowUnfree = true;`), or set this to `null` to use a
        `claude` found on `PATH` instead. Agents in Docker containers bring their own
        Claude Code and do not need this.
      '';
    };

  isLoopback =
    host:
    lib.elem host [
      "127.0.0.1"
      "::1"
      "localhost"
    ];

  openbotAdmin = pkgs.writeShellScriptBin "openbot-admin" ''
    # Run an `openbot` command (invite, create-owner, reset-password, doctor) against the
    # service's data folder, as the service user.
    if [ "$(id -u)" != 0 ]; then
      echo "openbot-admin: run as root (sudo openbot-admin $*)" >&2
      exit 1
    fi
    cd ${lib.escapeShellArg cfg.dataDir}
    exec ${pkgs.util-linux}/bin/runuser -u openbot -- ${pkgs.coreutils}/bin/env \
      OPENBOT_MODE=${cfg.mode} \
      OPENBOT_DATA_DIR=${lib.escapeShellArg cfg.dataDir} \
      ${
        lib.optionalString (cfg.publicUrl != null) "OPENBOT_PUBLIC_URL=${lib.escapeShellArg cfg.publicUrl}"
      } \
      ${lib.getExe cfg.package} "$@"
  '';
in
{
  options = {
    programs.openbot = {
      enable = mkEnableOption "the OpenBot desktop app";

      package = mkOption {
        type = types.package;
        default = pkgs.callPackage ./desktop.nix {
          openbot = pkgs.callPackage ./package.nix {
            inherit src version;
            withDesktop = true;
            claudeCode = null;
          };
          inherit (desktopCfg) claudeCode;
        };
        defaultText = literalExpression "openbot-desktop, built from the OpenBot flake with pkgs";
        description = ''
          The OpenBot desktop app. Its built-in updater is off on NixOS: update by updating
          the flake input (see system.autoUpgrade in docs/nixos.md).
        '';
      };

      claudeCode = claudeCodeOption "the desktop app";
    };

    services.openbot = {
      enable = mkEnableOption "the OpenBot server";

      package = mkOption {
        type = types.package;
        default = pkgs.callPackage ./package.nix {
          inherit src version;
          inherit (cfg) claudeCode;
        };
        defaultText = literalExpression "openbot-server, built from the OpenBot flake with pkgs";
        description = "The OpenBot server package (provides `bin/openbot`).";
      };

      claudeCode = claudeCodeOption "the server";

      mode = mkOption {
        type = types.enum [
          "individual"
          "enterprise"
        ];
        default = "enterprise";
        description = ''
          `enterprise`: a team server with invite links and passwords; the first person to
          open it creates the owner account.
          `individual`: one person, no passwords; the sign-in link is printed to the journal
          on every start (`journalctl -u openbot`). Usually you want the desktop app
          (programs.openbot) for individual use instead.
        '';
      };

      host = mkOption {
        type = types.str;
        default = "127.0.0.1";
        example = "0.0.0.0";
        description = ''
          Address to listen on. The default only accepts connections from this machine,
          which is what you want behind a reverse proxy that terminates HTTPS
          (services.caddy or services.nginx). Use `0.0.0.0` (and openFirewall) to serve
          plain HTTP to the network.
        '';
      };

      port = mkOption {
        type = types.port;
        default = 7420;
        description = "TCP port to listen on.";
      };

      publicUrl = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "https://chat.example.com";
        description = ''
          The address people use to reach OpenBot, without a trailing slash. Used in invite
          links and to check the origin of WebSocket connections. Set it whenever the server
          is behind a reverse proxy.
        '';
      };

      dataDir = mkOption {
        type = types.path;
        default = defaultDataDir;
        description = ''
          Folder for the SQLite database, the server secret, agent folders and logs.
          `.env` and `openbot.config.json` in this folder are read on start. Back it up.
        '';
      };

      environmentFile = mkOption {
        type = types.nullOr types.path;
        default = null;
        example = "/run/secrets/openbot.env";
        description = ''
          File with secret environment variables, one `NAME=value` per line, read by
          systemd when the service starts, for example `ANTHROPIC_API_KEY=sk-ant-...`.
          Keep it out of the Nix store (it is world-readable): use a path managed by
          agenix, sops-nix or a root-owned 0400 file. The Anthropic key can also be set
          in OpenBot's Settings page instead.
        '';
      };

      environment = mkOption {
        type = types.attrsOf types.str;
        default = { };
        example = {
          OPENBOT_LOG_LEVEL = "debug";
        };
        description = "Extra (non-secret) environment variables for the server.";
      };

      openFirewall = mkOption {
        type = types.bool;
        default = false;
        description = "Open `port` in the firewall. Only useful when `host` is not a loopback address.";
      };

      docker.enable = mkOption {
        type = types.bool;
        default = false;
        description = ''
          Run each AI agent in its own Docker container with a virtual desktop (the
          recommended agent runtime for enterprise mode). This enables
          `virtualisation.docker.enable` and adds the `openbot` user to the `docker` group.

          Security: membership in the `docker` group is equivalent to root on this
          machine, because whoever can talk to the Docker daemon can start a privileged
          container that mounts the host's file system. Enabling this means anyone who
          takes over the OpenBot server process can become root. The agents themselves
          run in unprivileged containers without access to the Docker socket. If that
          trade-off is not acceptable, run OpenBot on a dedicated machine or VM, or use
          rootless Docker or Podman and point `DOCKER_HOST` at it through `environment`.
        '';
      };
    };
  };

  config = mkMerge [
    (mkIf desktopCfg.enable {
      environment.systemPackages = [ desktopCfg.package ];
    })

    (mkIf cfg.enable {
      warnings = optional (cfg.openFirewall && isLoopback cfg.host) ''
        services.openbot.openFirewall is set but services.openbot.host is ${cfg.host}, so the
        server only accepts local connections. Set host = "0.0.0.0" or put a reverse proxy in front.
      '';

      users.users.openbot = {
        isSystemUser = true;
        group = "openbot";
        home = cfg.dataDir;
        description = "OpenBot server";
        extraGroups = optional cfg.docker.enable "docker";
      };
      users.groups.openbot = { };

      virtualisation.docker.enable = mkIf cfg.docker.enable true;

      networking.firewall.allowedTCPPorts = mkIf cfg.openFirewall [ cfg.port ];

      # `sudo openbot-admin invite`, `sudo openbot-admin create-owner --email ... --name ...`
      environment.systemPackages = [ openbotAdmin ];

      systemd.tmpfiles.settings."10-openbot" = mkIf (cfg.dataDir != defaultDataDir) {
        ${cfg.dataDir}.d = {
          user = "openbot";
          group = "openbot";
          mode = "0750";
        };
      };

      systemd.services.openbot = {
        description = "OpenBot server";
        wantedBy = [ "multi-user.target" ];
        wants = [ "network-online.target" ] ++ optional cfg.docker.enable "docker.service";
        after = [ "network-online.target" ] ++ optional cfg.docker.enable "docker.service";

        # Tools Claude Code and the agent runtimes call.
        path = [
          pkgs.bash
          pkgs.git
        ]
        ++ optional cfg.docker.enable config.virtualisation.docker.package;

        environment = {
          HOME = cfg.dataDir;
          NODE_ENV = "production";
        }
        // lib.optionalAttrs (cfg.publicUrl != null) { OPENBOT_PUBLIC_URL = cfg.publicUrl; }
        // cfg.environment;

        serviceConfig = {
          ExecStart = lib.escapeShellArgs [
            (lib.getExe cfg.package)
            "start"
            "--mode"
            cfg.mode
            "--host"
            cfg.host
            "--port"
            (toString cfg.port)
            "--data-dir"
            cfg.dataDir
          ];
          EnvironmentFile = optional (cfg.environmentFile != null) cfg.environmentFile;
          WorkingDirectory = cfg.dataDir;

          # Not DynamicUser: the docker group must be a supplementary group of a stable user.
          User = "openbot";
          Group = "openbot";
          StateDirectory = mkIf (cfg.dataDir == defaultDataDir) "openbot";
          StateDirectoryMode = "0750";
          UMask = "0027";

          Restart = "on-failure";
          RestartSec = "5s";
          TimeoutStopSec = "20s";

          # Hardening
          NoNewPrivileges = true;
          PrivateTmp = true;
          ProtectSystem = "strict";
          ReadWritePaths = [ cfg.dataDir ];
          ProtectHome = true;
          PrivateDevices = true;
          ProtectKernelTunables = true;
          ProtectKernelModules = true;
          ProtectKernelLogs = true;
          ProtectControlGroups = true;
          ProtectClock = true;
          ProtectHostname = true;
          ProtectProc = "invisible";
          LockPersonality = true;
          RestrictRealtime = true;
          RestrictSUIDSGID = true;
          RemoveIPC = true;
          SystemCallArchitectures = "native";
          RestrictAddressFamilies = [
            "AF_UNIX"
            "AF_INET"
            "AF_INET6"
            "AF_NETLINK"
          ];
          CapabilityBoundingSet = if cfg.port < 1024 then [ "CAP_NET_BIND_SERVICE" ] else [ "" ];
          AmbientCapabilities = optionals (cfg.port < 1024) [ "CAP_NET_BIND_SERVICE" ];
          # Not set on purpose:
          #  - MemoryDenyWriteExecute: V8's JIT needs writable+executable memory.
          #  - RestrictNamespaces / a syscall filter in individual mode: Claude Code's own
          #    sandbox (bubblewrap) creates namespaces and mounts for agents on this machine.
        }
        // lib.optionalAttrs (cfg.mode == "enterprise") {
          # Enterprise agents run in Docker containers; the server itself is plain Node.js.
          SystemCallFilter = [
            "@system-service"
            "~@privileged"
          ];
          SystemCallErrorNumber = "EPERM";
        };
      };
    })
  ];
}
