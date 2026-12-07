# Adds openbot-server and openbot-desktop to a nixpkgs package set.
#   pkgs.openbot-server.override { claudeCode = null; }   # use a `claude` from PATH instead
{ src, version }:
final: {
  openbot-server = final.callPackage ./package.nix { inherit src version; };

  openbot-desktop = final.callPackage ./desktop.nix {
    # The desktop wrapper sets OPENBOT_CLAUDE_PATH itself, so the inner build does not
    # need (or force evaluation of) Claude Code.
    openbot = final.openbot-server.override {
      withDesktop = true;
      claudeCode = null;
    };
  };
}
