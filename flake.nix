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
        # One-off script as a character on the running server, with the policy's sandbox opened
        # for that run only and put back afterwards (rpchat-server sandbox --open-sandbox):
        #   nix run .#sandbox -- <pack-id>/<character-id> --file script.ts [--input '<json>']
        #   nix run .#sandbox -- <pack-id>/<character-id> --eval 'return await lib.x()'
        # Uses the installed rpchat-server (override with RPCHAT_SERVER=/path/to/rpchat-server).
        apps.sandbox = {
          type = "app";
          program = toString (pkgs.writeShellScript "rpchat-sandbox" ''
            exec "''${RPCHAT_SERVER:-rpchat-server}" sandbox --open-sandbox "$@"
          '');
        };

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
