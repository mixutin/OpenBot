# The source tree the packages are built from: only what `npm ci && npm run build`
# needs, so editing docs, CI files or the Nix files themselves does not cause a rebuild.
# Inside a flake only git-tracked files are visible; build output and local state
# that may exist in a working copy (`nix build path:.`) are left out as well.
{ lib, root }:
let
  fs = lib.fileset;
  existing = paths: lib.filter builtins.pathExists paths;

  workspaces = existing [
    (root + "/packages/shared")
    (root + "/apps/server")
    (root + "/apps/web")
    # Optional, so the server still builds from a checkout without the desktop app.
    (root + "/apps/desktop")
  ];

  generated = existing (
    lib.concatMap (
      ws:
      map (d: ws + "/${d}") [
        "node_modules"
        "dist"
        "release"
        "web-dist"
        ".env"
        "openbot.config.json"
      ]
    ) workspaces
  );
in
fs.toSource {
  inherit root;
  fileset = fs.difference (fs.unions (
    [
      (root + "/package.json")
      (root + "/package-lock.json")
      (root + "/tsconfig.base.json")
    ]
    ++ workspaces
  )) (fs.unions generated);
}
