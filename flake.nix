{
  description = "OpenBot: a workspace where people and teams of Claude-powered AI agents chat and work together";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";

  outputs =
    { self, nixpkgs }:
    let
      inherit (nixpkgs) lib;

      linuxSystems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      # The server (and `nix run .#server`) also works on Apple Silicon Macs; the desktop
      # app there is the regular .dmg from GitHub Releases.
      systems = linuxSystems ++ [ "aarch64-darwin" ];
      forAllSystems = f: lib.genAttrs systems (system: f system);

      src = import ./nix/source.nix {
        inherit lib;
        root = ./.;
      };

      # 0.1.0-unstable-2026-12-07 (date of the commit the flake was built from).
      baseVersion = (lib.importJSON ./apps/server/package.json).version;
      date = self.lastModifiedDate or "19700101000000";
      version = "${baseVersion}-unstable-${builtins.substring 0 4 date}-${builtins.substring 4 2 date}-${builtins.substring 6 2 date}";

      # The flake's own package set. Claude Code (unfree) is allowed here, and only it, so
      # `nix run github:mixutin/OpenBot` works without configuration. The NixOS module
      # builds from *your* nixpkgs and follows your nixpkgs.config instead.
      pkgsFor =
        system:
        import nixpkgs {
          inherit system;
          config.allowUnfreePredicate = pkg: lib.getName pkg == "claude-code";
          overlays = [ self.overlays.default ];
        };
    in
    {
      # pkgs.openbot-server and pkgs.openbot-desktop, built from this flake's source with
      # the nixpkgs they are applied to.
      overlays.default = final: _prev: import ./nix/overlay.nix { inherit src version; } final;

      packages = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        {
          inherit (pkgs) openbot-server;
          default = if lib.elem system linuxSystems then pkgs.openbot-desktop else pkgs.openbot-server;
        }
        // lib.optionalAttrs (lib.elem system linuxSystems) {
          inherit (pkgs) openbot-desktop;
        }
      );

      apps = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          server = {
            type = "app";
            program = lib.getExe pkgs.openbot-server;
            meta.description = "OpenBot server: openbot start --mode individual|enterprise";
          };
        in
        {
          inherit server;
          default =
            if lib.elem system linuxSystems then
              {
                type = "app";
                program = lib.getExe pkgs.openbot-desktop;
                meta.description = "OpenBot desktop app";
              }
            else
              server;
        }
      );

      # services.openbot (server) and programs.openbot (desktop app).
      nixosModules.default = import ./nix/module.nix { inherit src version; };
      nixosModules.openbot = self.nixosModules.default;

      checks = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        {
          formatting =
            pkgs.runCommandLocal "openbot-nix-formatting" { nativeBuildInputs = [ pkgs.nixfmt ]; }
              ''
                cd ${./.}
                nixfmt --check flake.nix nix/*.nix nix/tests/*.nix
                touch $out
              '';
        }
        // lib.optionalAttrs (lib.elem system linuxSystems) {
          # Evaluates a NixOS system that uses the module (no VM, nothing large to build).
          module = import ./nix/tests/module-eval.nix {
            inherit pkgs;
            nixosSystem = nixpkgs.lib.nixosSystem;
            module = self.nixosModules.default;
          };
        }
      );

      # The full NixOS VM test boots a machine with services.openbot (enterprise mode) and
      # requests /api/bootstrap. It needs KVM and builds everything, so it is not part of
      # `nix flake check`:  nix build .#nixosTests.service -L
      legacyPackages = lib.genAttrs linuxSystems (system: {
        nixosTests.service = (pkgsFor system).testers.runNixOSTest (
          import ./nix/tests/service.nix { module = self.nixosModules.default; }
        );
      });

      devShells = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.nodejs_24
              pkgs.nixfmt
            ];
            # npm installs Claude Code's binary for this platform; on NixOS it needs nix-ld,
            # so point OpenBot at nixpkgs' build instead.
            OPENBOT_CLAUDE_PATH = lib.optionalString (lib.meta.availableOn pkgs.stdenv.hostPlatform pkgs.claude-code) (
              lib.getExe pkgs.claude-code
            );
          };
        }
      );

      formatter = forAllSystems (system: (pkgsFor system).nixfmt-tree);
    };
}
