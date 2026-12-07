# Cheap check for `nix flake check`: evaluates NixOS systems that use the module and
# checks the generated systemd unit, without building OpenBot or booting a VM.
{
  pkgs,
  nixosSystem,
  module,
}:
let
  inherit (pkgs) lib;

  eval =
    extra:
    nixosSystem {
      modules = [
        module
        {
          nixpkgs.pkgs = pkgs;
          boot.loader.grub.enable = false;
          fileSystems."/" = {
            device = "none";
            fsType = "tmpfs";
          };
          system.stateVersion = "26.11";
        }
        extra
      ];
    };

  enterprise = eval {
    services.openbot = {
      enable = true;
      publicUrl = "https://chat.example.com";
      docker.enable = true;
      openFirewall = true;
      host = "0.0.0.0";
    };
    programs.openbot.enable = true;
  };

  individual = eval {
    services.openbot = {
      enable = true;
      mode = "individual";
      dataDir = "/srv/openbot";
      claudeCode = null;
    };
  };

  unit = system: system.config.systemd.services.openbot;
  strip = builtins.unsafeDiscardStringContext;

  checks = {
    "enterprise: ExecStart" =
      lib.hasSuffix "/bin/openbot start --mode enterprise --host 0.0.0.0 --port 7420 --data-dir /var/lib/openbot" (
        (unit enterprise).serviceConfig.ExecStart
      );
    "enterprise: docker group" = lib.elem "docker" enterprise.config.users.users.openbot.extraGroups;
    "enterprise: docker enabled" = enterprise.config.virtualisation.docker.enable;
    "enterprise: firewall" = lib.elem 7420 enterprise.config.networking.firewall.allowedTCPPorts;
    "enterprise: public URL" =
      (unit enterprise).environment.OPENBOT_PUBLIC_URL == "https://chat.example.com";
    "enterprise: StateDirectory" = (unit enterprise).serviceConfig.StateDirectory == "openbot";
    "enterprise: syscall filter" = (unit enterprise).serviceConfig ? SystemCallFilter;
    "enterprise: claude path" = lib.hasInfix "OPENBOT_CLAUDE_PATH" (
      strip enterprise.config.services.openbot.package.installPhase
    );
    "desktop installed" = lib.any (
      p: (p.pname or "") == "openbot-desktop"
    ) enterprise.config.environment.systemPackages;
    "individual: ExecStart" = lib.hasInfix "--mode individual" (unit individual)
    .serviceConfig.ExecStart;
    "individual: no docker group" =
      !(lib.elem "docker" individual.config.users.users.openbot.extraGroups);
    "individual: ReadWritePaths" = (unit individual).serviceConfig.ReadWritePaths == [ "/srv/openbot" ];
    "individual: tmpfiles" =
      individual.config.systemd.tmpfiles.settings."10-openbot"."/srv/openbot".d.user == "openbot";
    "individual: no claude path" =
      !(lib.hasInfix "OPENBOT_CLAUDE_PATH" (
        strip individual.config.services.openbot.package.installPhase
      ));
    "individual: no syscall filter" = !((unit individual).serviceConfig ? SystemCallFilter);
  };

  failed = lib.attrNames (lib.filterAttrs (_: ok: !ok) checks);
in
if failed != [ ] then
  throw "OpenBot module checks failed: ${lib.concatStringsSep ", " failed}"
else
  pkgs.writeText "openbot-module-eval" (
    builtins.toJSON {
      checks = lib.attrNames checks;
      # Instantiating the whole system catches evaluation errors anywhere in it.
      enterprise = strip enterprise.config.system.build.toplevel.drvPath;
      individual = strip individual.config.system.build.toplevel.drvPath;
    }
  )
