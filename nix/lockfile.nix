# Helpers that prepare package-lock.json for pkgs.importNpmLock.
#
# importNpmLock turns every entry of the lock file into its own fetchurl
# derivation, so anything left in the lock is downloaded. We drop:
#
#  - the Claude Code native binary packages (@anthropic-ai/claude-agent-sdk-<os>-<cpu>,
#    about 430 MB each). OpenBot never bundles them: the wrapper points
#    OPENBOT_CLAUDE_PATH at nixpkgs' claude-code instead.
#  - optional packages built for another OS, CPU or libc (esbuild, rolldown,
#    lightningcss, fsevents, ... for the 20-odd platforms this build is not for).
#
# npm treats missing optional dependencies as "not installed on this platform",
# exactly as it does on a normal `npm ci`.
{ lib }:
let
  # npm's os/cpu/libc fields: a list of allowed values, or of "!value" exclusions.
  allows =
    list: value:
    if list == null || list == [ ] then
      true
    else
      let
        excluded = map (lib.removePrefix "!") (lib.filter (lib.hasPrefix "!") list);
        included = lib.filter (v: !lib.hasPrefix "!" v) list;
      in
      if included != [ ] then lib.elem value included else !lib.elem value excluded;

  isClaudeBinary =
    path: builtins.match "(.*/)?node_modules/@anthropic-ai/claude-agent-sdk-[^/]+" path != null;
in
{
  inherit isClaudeBinary;

  # filterLock :: platform -> lockJSON -> lockJSON
  # `platform` is stdenv.hostPlatform (uses .node.platform, .node.arch, .isMusl).
  filterLock =
    platform: lock:
    let
      os = platform.node.platform; # "linux" | "darwin"
      cpu = platform.node.arch; # "x64" | "arm64"
      libc = if platform.isMusl then "musl" else "glibc";
      forThisPlatform =
        pkg:
        allows (pkg.os or null) os
        && allows (pkg.cpu or null) cpu
        && (os != "linux" || allows (pkg.libc or null) libc);
      # Lock files often omit `libc`; native packages then carry it in their name.
      wrongLibcName =
        path: pkg: os == "linux" && pkg ? os && libc == "glibc" && lib.hasSuffix "-musl" path;
      keep =
        path: pkg:
        !(isClaudeBinary path)
        && (!(pkg.optional or false) || (forThisPlatform pkg && !wrongLibcName path pkg));
    in
    lock // { packages = lib.filterAttrs keep lock.packages; };
}
