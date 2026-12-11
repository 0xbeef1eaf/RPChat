#!/usr/bin/env bash
set -euo pipefail

# Install rpchat-server as a headless systemd service (user or system).
#
# Usage:
#   deploy/systemd/install.sh --user   [--no-tailnet] [--no-speech]
#   sudo deploy/systemd/install.sh --system [--no-tailnet] [--no-speech]

MODE="user"
ENABLE_TAILNET=1
ENABLE_SPEECH=1

for arg in "$@"; do
  case "$arg" in
    --user) MODE="user" ;;
    --system) MODE="system" ;;
    --tailnet) ENABLE_TAILNET=1 ;;
    --no-tailnet) ENABLE_TAILNET=0 ;;
    --no-speech) ENABLE_SPEECH=0 ;;
    -h|--help)
      echo "Usage: $0 [--user | --system] [--no-tailnet] [--no-speech]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
NODE_BIN="$(command -v node)"
CLI_JS="$REPO_ROOT/apps/server/dist/cli.js"
TSNET_BIN="$REPO_ROOT/apps/server/bin/rp-tsnet"

if [[ ! -f "$CLI_JS" ]]; then
  echo "[install] Building @rp/server..."
  (cd "$REPO_ROOT" && pnpm build:packages)
fi

if [[ "$ENABLE_TAILNET" -eq 1 && ! -f "$TSNET_BIN" ]]; then
  echo "[install] Building userspace tailnet helper (rp-tsnet)..."
  (cd "$REPO_ROOT" && pnpm build:tsnet)
fi

SPEECH_BIN="$REPO_ROOT/apps/server/bin/rp-speech"
if [[ "$ENABLE_SPEECH" -eq 1 && ! -f "$SPEECH_BIN" ]]; then
  if command -v cargo >/dev/null 2>&1; then
    echo "[install] Building the speech engine (rp-speech: speech to text and the character voices)..."
    (cd "$REPO_ROOT" && pnpm build:speech) || echo "[install] rp-speech did not build; the server runs without its own speech (see deploy/systemd/env.example)" >&2
  else
    echo "[install] cargo not found: skipping rp-speech (voice messages stay untranscribed). Build it later with pnpm build:speech." >&2
  fi
fi

write_wrapper() {
  local dest="$1"
  mkdir -p "$(dirname "$dest")"
  cat > "$dest" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$CLI_JS" "\$@"
EOF
  chmod 0755 "$dest"
}

if [[ "$MODE" == "user" ]]; then
  WRAPPER="$HOME/.local/bin/rpchat-server"
  UNIT_DIR="$HOME/.config/systemd/user"
  ENV_DIR="$HOME/.config/rpchat-server"
  ENV_FILE="$ENV_DIR/env"
  DATA_DIR="$HOME/.local/share/rpchat-server"

  write_wrapper "$WRAPPER"
  mkdir -p "$UNIT_DIR" "$ENV_DIR" "$DATA_DIR"
  chmod 0700 "$DATA_DIR"
  cp "$SCRIPT_DIR/rpchat-server.user.service" "$UNIT_DIR/rpchat-server.service"

  if [[ ! -f "$ENV_FILE" ]]; then
    cp "$SCRIPT_DIR/env.example" "$ENV_FILE"
    if [[ "$ENABLE_TAILNET" -eq 0 ]]; then
      echo "RP_TAILNET=0" >> "$ENV_FILE"
    fi
    chmod 0600 "$ENV_FILE"
  fi

  systemctl --user daemon-reload
  systemctl --user enable --now rpchat-server.service
  echo ""
  echo "Installed user service: rpchat-server.service"
  echo "  Config:    $ENV_FILE"
  echo "  Data:      $DATA_DIR"
  echo "  Logs:      journalctl --user -u rpchat-server -f"
  echo "  Tailscale: $WRAPPER tailscale"
  echo "  Status:    $WRAPPER status"
  echo "  Pair QR:   $WRAPPER pair"
else
  if [[ "$EUID" -ne 0 ]]; then
    echo "System installation requires root (use sudo or pass --user)." >&2
    exit 1
  fi
  if ! id -u rpchat >/dev/null 2>&1; then
    useradd --system --home-dir /var/lib/rpchat-server --shell /usr/sbin/nologin rpchat
  fi
  WRAPPER="/usr/local/bin/rpchat-server"
  ENV_DIR="/etc/rpchat-server"
  ENV_FILE="$ENV_DIR/env"
  DATA_DIR="/var/lib/rpchat-server"

  write_wrapper "$WRAPPER"
  mkdir -p "$ENV_DIR" "$DATA_DIR"
  chown rpchat:rpchat "$DATA_DIR"
  chmod 0700 "$DATA_DIR"
  cp "$SCRIPT_DIR/rpchat-server.service" /etc/systemd/system/rpchat-server.service

  if [[ ! -f "$ENV_FILE" ]]; then
    cp "$SCRIPT_DIR/env.example" "$ENV_FILE"
    if [[ "$ENABLE_TAILNET" -eq 0 ]]; then
      echo "RP_TAILNET=0" >> "$ENV_FILE"
    fi
    chown root:rpchat "$ENV_FILE"
    chmod 0640 "$ENV_FILE"
  fi

  systemctl daemon-reload
  systemctl enable --now rpchat-server.service
  echo ""
  echo "Installed system service: rpchat-server.service"
  echo "  Config:    $ENV_FILE"
  echo "  Data:      $DATA_DIR"
  echo "  Logs:      journalctl -u rpchat-server -f"
  echo "  Tailscale: rpchat-server tailscale"
  echo "  Status:    sudo -u rpchat rpchat-server status --data $DATA_DIR"
  echo "  Pair QR:   sudo -u rpchat rpchat-server pair --data $DATA_DIR"
fi
