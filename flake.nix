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

        # Commits and GitHub calls in this repo are always 0xbeef1eaf's. The environment beats
        # ~/.gitconfig, so this holds whichever identity the machine defaults to. The gh login lives
        # in its own config dir (`GH_CONFIG_DIR=… gh auth login` once); override it with
        # RPCHAT_GH_CONFIG_DIR if yours is elsewhere.
        identity = ''
          export GIT_AUTHOR_NAME=0xbeef1eaf
          export GIT_AUTHOR_EMAIL=151461594+0xbeef1eaf@users.noreply.github.com
          export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME"
          export GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
          export GH_CONFIG_DIR="''${RPCHAT_GH_CONFIG_DIR:-$HOME/.config/gh-0xbeef1eaf}"
          # git push over https asks the same gh login for its token.
          export GIT_CONFIG_COUNT=2
          export GIT_CONFIG_KEY_0=credential.https://github.com.helper GIT_CONFIG_VALUE_0=
          export GIT_CONFIG_KEY_1=credential.https://github.com.helper GIT_CONFIG_VALUE_1='!gh auth git-credential'
          if ! gh auth status --hostname github.com >/dev/null 2>&1; then
            echo "rpchat: gh is not logged in under $GH_CONFIG_DIR; run: gh auth login (as 0xbeef1eaf)" >&2
          elif ! gh auth status --hostname github.com 2>/dev/null | grep -q 'account 0xbeef1eaf'; then
            echo "rpchat: gh under $GH_CONFIG_DIR is not the 0xbeef1eaf account" >&2
          fi
        '';

        common = with pkgs; [
          git
          gh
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
            ${identity}
            export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
          '';
        };

        # The Flutter phone app (apps/companion); large, so a shell of its own:
        #   nix develop .#companion -c sh -c 'cd apps/companion && flutter test'
        devShells.companion = pkgs.mkShell {
          packages = common ++ [ pkgs.flutter ];
          shellHook = ''
            ${identity}
            export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
          '';
        };
      });
}
