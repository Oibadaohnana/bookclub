{
  description = "Bibliothek -- the book club's online EPUB library and reader";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forEachSystem = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      formatter = forEachSystem (pkgs: pkgs.nixfmt-rfc-style);

      packages = forEachSystem (pkgs: {
        default = pkgs.stdenvNoCC.mkDerivation {
          pname = "bookclub";
          version = "1.0.0";
          src = nixpkgs.lib.fileset.toSource {
            root = ./.;
            fileset = nixpkgs.lib.fileset.unions [
              ./server.py
              ./epub.py
              ./static
              ./reader
            ];
          };
          nativeBuildInputs = [ pkgs.makeWrapper ];
          installPhase = ''
            mkdir -p $out/share/bookclub $out/bin
            cp -r server.py epub.py static reader $out/share/bookclub/
            makeWrapper ${pkgs.python3}/bin/python3 $out/bin/bookclub-server \
              --add-flags $out/share/bookclub/server.py \
              --set PYTHONDONTWRITEBYTECODE 1
          '';
          meta = {
            description = "Book club library server with its EPUB reader";
            mainProgram = "bookclub-server";
          };
        };
      });

      devShells = forEachSystem (pkgs: {
        default = pkgs.mkShell {
          name = "bookclub";
          packages = [ pkgs.python3 ];
          shellHook = ''
            echo "bookclub dev shell: BOOKCLUB_PASSWORD=test python3 server.py"
          '';
        };
      });
    };
}
