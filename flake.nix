{
  description = "rpchat: dev shells for the monorepo (TypeScript apps, native helpers, phone companion)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = nixpkgs.legacyPackages.${system};

        common = with pkgs; [
          git
          nodejs_22
          pnpm_10
          # native/: rpchatd, media-gpui, overlay-wlr (Rust) and rp-tsnet (Go)
          cargo
          rustc
          rustfmt
          clippy
          pkg-config
          go
          # native/speech: ort fetches ONNX Runtime over native TLS at build time.
          openssl
        ];
      in
      {
        devShells.default = pkgs.mkShell {
          packages = common;
          shellHook = ''
            export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
          '';
        };

        # The Flutter phone app (apps/companion); large, so a shell of its own:
        #   nix develop .#companion -c sh -c 'cd apps/companion && flutter test'
        devShells.companion = pkgs.mkShell {
          packages = common ++ [ pkgs.flutter ];
          shellHook = ''
            export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
          '';
        };
      });
}
