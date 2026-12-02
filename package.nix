{ lib, buildNpmPackage, nodejs_26 }:

buildNpmPackage {
  pname = "mdpx";
  version = (lib.importJSON ./package.json).version;

  src = ./.;

  nodejs = nodejs_26;

  npmDepsHash = "sha256-EY43l3WmlJ9DT+IMsl68EI8pClKy5W26EMdcNiUWzpE=";

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    usage=$($out/bin/mdpx 2>&1 || true)
    grep -q "usage: mdpx" <<< "$usage"
    runHook postInstallCheck
  '';

  meta.mainProgram = "mdpx";
}
