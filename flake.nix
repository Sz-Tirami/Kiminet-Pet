{
  description = "Kiminet Pet (基米奈 AI 伴学桌面猫娘桌宠) — NixOS / Linux Flake";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (pkgs:
        let
          kiminet-pet = pkgs.stdenvNoCC.mkDerivation {
            pname = "kiminet-pet";
            version = "1.1.0";

            src = pkgs.lib.cleanSource ./hakimi-pet;

            nativeBuildInputs = [ pkgs.makeWrapper ];

            dontBuild = true;

            installPhase = ''
              runHook preInstall

              mkdir -p "$out/share/kiminet-pet/data"
              cp -r src config skins package.json "$out/share/kiminet-pet/"
              if [ -f data/README.md ]; then
                cp data/README.md "$out/share/kiminet-pet/data/"
              fi

              mkdir -p "$out/share/icons/hicolor/256x256/apps"
              cp src/main/assets/app-icon.png "$out/share/icons/hicolor/256x256/apps/kiminet-pet.png"

              mkdir -p "$out/share/applications"
              cat > "$out/share/applications/kiminet-pet.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Kiminet Pet
GenericName=AI Study Companion Pet
Comment=基米奈 AI 伴学桌面猫娘桌宠
Exec=kiminet-pet
Icon=kiminet-pet
Terminal=false
Categories=Utility;Education;
StartupWMClass=kiminet-pet
DESKTOP

              mkdir -p "$out/bin"
              cat > "$out/bin/.kiminet-pet-launcher" <<EOF
#!${pkgs.bash}/bin/bash
set -euo pipefail
unset ELECTRON_RUN_AS_NODE

if [ -z "\''${HAKIMI_PET_DATA_DIR:-}" ]; then
  export HAKIMI_PET_DATA_DIR="\''${XDG_DATA_HOME:-\$HOME/.local/share}/kiminet-pet"
fi

extra_flags=()
if [ -n "\''${WAYLAND_DISPLAY:-}" ]; then
  extra_flags+=(--ozone-platform=wayland --enable-wayland-ime --wayland-text-input-version=3)
fi

if [ -n "\''${KIMINET_PET_ELECTRON_FLAGS:-}" ]; then
  # shellcheck disable=SC2206
  user_flags=( \$KIMINET_PET_ELECTRON_FLAGS )
  extra_flags+=("\''${user_flags[@]}")
fi

exec "${pkgs.electron}/bin/electron" "$out/share/kiminet-pet" --class=kiminet-pet "\''${extra_flags[@]}" "\$@"
EOF
              chmod +x "$out/bin/.kiminet-pet-launcher"
              makeWrapper "$out/bin/.kiminet-pet-launcher" "$out/bin/kiminet-pet"

              runHook postInstall
            '';

            meta = with pkgs.lib; {
              description = "基米奈 AI 伴学桌面猫娘桌宠 (Kiminet Pet)";
              homepage = "https://github.com/Sz-Tirami/Kiminet-Pet";
              license = {
                fullName = "MIT + NO CLAUDE License (MITNC-1.0)";
                spdxId = "LicenseRef-MITNC-1.0";
                url = "https://github.com/the-shop/mitnc/blob/main/LICENSE";
                free = false;
                redistributable = false;
              };
              mainProgram = "kiminet-pet";
              platforms = [ "x86_64-linux" "aarch64-linux" ];
            };
          };
        in
        {
          default = kiminet-pet;
          kiminet-pet = kiminet-pet;
        }
      );

      apps = forAllSystems (pkgs: {
        default = {
          type = "app";
          program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.default}/bin/kiminet-pet";
          meta = self.packages.${pkgs.stdenv.hostPlatform.system}.default.meta;
        };
      });

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [
            nodejs
            electron
          ];
          shellHook = ''
            unset ELECTRON_RUN_AS_NODE
          '';
        };
      });
    };
}
