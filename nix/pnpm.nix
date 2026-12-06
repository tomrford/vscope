{
  lib,
  stdenv,
  stdenvNoCC,
  fetchurl,
  makeWrapper,
  autoPatchelfHook,
  version,
}: let
  # The Nixpkgs 26.11 package is older than the version in package.json.
  releases = {
    aarch64-darwin = {
      name = "darwin-arm64";
      hash = "sha256-O3GooM8/G9uNZcLQa/VFdSAe5KYrfsVo6HSvXDECJ2A=";
    };
    x86_64-darwin = {
      name = "darwin-x64";
      hash = "sha256-jSJOtmmjIWKKFnpNwNysvyXTrqRGtnaD+DQKp4WOiAU=";
    };
    aarch64-linux = {
      name = "linux-arm64";
      hash = "sha256-Mhdn63k5w9CVd/7XfRwMGwgCtpAADzATguoLkpfgHC4=";
    };
    x86_64-linux = {
      name = "linux-x64";
      hash = "sha256-GydBLJ2GdjtXIqblY8NPiU6d3PqPYT2HeKR2YztORAI=";
    };
  };
  release = releases.${stdenvNoCC.hostPlatform.system};
in
  stdenvNoCC.mkDerivation {
    pname = "pnpm";
    inherit version;

    src = fetchurl {
      url = "https://github.com/pnpm/pnpm/releases/download/v${version}/pnpm-${release.name}.tar.gz";
      inherit (release) hash;
    };

    sourceRoot = ".";
    nativeBuildInputs = [makeWrapper] ++ lib.optional stdenvNoCC.hostPlatform.isLinux autoPatchelfHook;
    buildInputs = lib.optional stdenvNoCC.hostPlatform.isLinux stdenv.cc.cc.lib;
    dontBuild = true;
    dontConfigure = true;

    installPhase = ''
      runHook preInstall
      install -Dm755 pnpm "$out/libexec/pnpm/pnpm"
      cp -R dist "$out/libexec/pnpm/dist"
      mkdir -p "$out/bin"
      ln -s "$out/libexec/pnpm/pnpm" "$out/bin/pnpm"
      makeWrapper "$out/libexec/pnpm/pnpm" "$out/bin/pnpx" --add-flag dlx
      ln -s pnpm "$out/bin/pn"
      ln -s pnpx "$out/bin/pnx"
      runHook postInstall
    '';

    meta = {
      description = "Fast, disk space efficient package manager for JavaScript";
      homepage = "https://pnpm.io/";
      license = lib.licenses.mit;
      mainProgram = "pnpm";
      platforms = builtins.attrNames releases;
    };
  }
