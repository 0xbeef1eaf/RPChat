#!/usr/bin/env node
/**
 * Builds the native Linux pieces and copies them where electron-builder picks them up:
 *  - native/media-gpui  → resources/bin/rp-media-gpui (GPUI + GStreamer media overlay helper;
 *    needs GStreamer, Wayland, xkbcommon and XCB development libraries),
 *  - native/overlay-wlr → resources/bin/rp-overlay-wlr (wlr-layer-shell overlay helper; needs
 *    the GTK/WebKit development libraries),
 *  - native/rpchatd   → resources/bin/rpchatd (input lock / injection daemon; no system
 *    libraries) plus native/rpchatd/dist/* and install.sh → resources/system/.
 * Each part skips with a notice when its toolchain is missing (exit 1 only with
 * RP_REQUIRE_NATIVE=1).
 *
 * Two knobs for CI:
 *  - RP_CARGO_PROFILE: the Cargo profile to build (default `release`). CI uses `ci` (release
 *    without LTO, more codegen units), which builds into target/ci and never touches release's.
 *  - RP_NATIVE_CACHE: a directory of binaries keyed on everything that goes into them (the crate's
 *    files, the toolchain, the profile, the environment its build scripts read). A part whose key
 *    is there is copied from it instead of built; a part that is built is stored there. CI keeps
 *    the directory with actions/cache, so a pull request that changes no native code compiles none.
 *    Entries this run did not use are removed; in GitHub Actions the step output
 *    `native-cache-updated` says whether one was added (so the cache is saved only then).
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, '..');
const nativeDir = resolve(appDir, '../../native');
const require = process.env.RP_REQUIRE_NATIVE === '1';
let failed = false;
let skipped = false;

/**
 * Note what `RP_REQUIRE_NATIVE=1` means before adding a part here: the release workflow sets it, so
 * a skip that is merely a notice on a developer's machine **fails the release build**. Anything
 * added below therefore needs its toolchain in *both* ci.yml and release.yml, not just the one that
 * runs on pull requests.
 */
function skip(what, reason) {
  console.log(`[build-native] skipping ${what}: ${reason}`);
  skipped = true;
  if (require) failed = true;
}

function has(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: 'ignore' });
  return !r.error && r.status === 0;
}

const cargoProfile = process.env.RP_CARGO_PROFILE || 'release';
const cacheDir = process.env.RP_NATIVE_CACHE ? resolve(process.env.RP_NATIVE_CACHE) : undefined;
const usedEntries = new Set();
let cacheUpdated = false;

/** Output of `cmd args` (a tool's version), or '' when it is not there. */
function versionOf(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return r.error || r.status !== 0 ? '' : r.stdout;
}

/** Every file under `dir` (relative path and contents), skipping build output and VCS data. */
function hashTree(hash, dir, rel = '') {
  for (const name of readdirSync(join(dir, rel)).sort()) {
    if (name === 'target' || name === '.git') continue;
    const path = join(rel, name);
    const full = join(dir, path);
    if (statSync(full).isDirectory()) hashTree(hash, dir, path);
    else hash.update(`\0${path}\0`).update(readFileSync(full));
  }
}

/** The cache key of one part: its name, inputs and the environment that shapes the binary. */
function cacheKey(name, parts) {
  const hash = createHash('sha256').update(name);
  for (const p of parts) {
    if (typeof p === 'string') hash.update(`\0${p}`);
    else hashTree(hash, p.dir);
  }
  return `${name}-${hash.digest('hex').slice(0, 32)}`;
}

/** Copy the cached binary for `key` to `target`; false when there is none. */
function fromCache(key, target) {
  if (!cacheDir) return false;
  usedEntries.add(key);
  const entry = join(cacheDir, key);
  if (!existsSync(entry)) return false;
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(entry, target);
  chmodSync(target, 0o755);
  console.log(`[build-native] ${key}: unchanged, copied from the native cache`);
  return true;
}

function toCache(key, built) {
  if (!cacheDir) return;
  mkdirSync(cacheDir, { recursive: true });
  copyFileSync(built, join(cacheDir, key));
  cacheUpdated = true;
}

/** Keep the cache to what this run used, so it holds one binary per part. */
function pruneCache() {
  if (!cacheDir || !existsSync(cacheDir) || usedEntries.size === 0) return;
  for (const name of readdirSync(cacheDir)) {
    if (!name.startsWith('.') && !usedEntries.has(name)) rmSync(join(cacheDir, name), { force: true });
  }
  // In GitHub Actions: tell the step (its `native-cache-updated` output) whether there is anything new to save.
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `native-cache-updated=${cacheUpdated}\n`);
}

/** What a cargo build's output depends on besides the crate's own files. */
function cargoInputs(crateDir, extra = []) {
  return [
    { dir: crateDir },
    cargoProfile,
    versionOf('rustc', ['-vV']),
    ...['RUSTFLAGS', 'RUST_FONTCONFIG_DLOPEN', 'PKG_CONFIG_PATH', 'RP_REQUIRE_BPF', 'CLANG'].map((k) => `${k}=${process.env[k] ?? ''}`),
    ...extra,
  ];
}

function cargoBuild(name, manifest, target, extraInputs = []) {
  const key = cacheDir ? cacheKey(name, cargoInputs(dirname(manifest), extraInputs)) : '';
  if (key && fromCache(key, target)) return;
  console.log(`[build-native] cargo build --profile ${cargoProfile} (${name})`);
  try {
    execFileSync('cargo', ['build', '--profile', cargoProfile, '--manifest-path', manifest], { stdio: 'inherit' });
  } catch (err) {
    console.error(`[build-native] cargo build failed for ${name}: ${err.message}`);
    process.exit(1);
  }
  const built = resolve(dirname(manifest), `target/${cargoProfile}/${name}`);
  if (!existsSync(built)) {
    console.error(`[build-native] expected binary at ${built}`);
    process.exit(1);
  }
  if (key) toCache(key, built);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(built, target);
  chmodSync(target, 0o755);
  console.log(`[build-native] copied to ${target}`);
}

function buildMediaHelper() {
  const manifest = resolve(nativeDir, 'media-gpui/Cargo.toml');
  if (!existsSync(manifest)) return skip('rp-media-gpui', `${manifest} not found`);
  if (!has('pkg-config', ['--exists', 'gstreamer-1.0', 'gstreamer-app-1.0', 'gstreamer-video-1.0', 'wayland-client', 'xkbcommon', 'xcb'])) {
    return skip('rp-media-gpui', 'gstreamer-1.0 / wayland-client / xkbcommon / xcb development libraries not found (pkg-config)');
  }
  cargoBuild('rp-media-gpui', manifest, resolve(appDir, 'resources/bin/rp-media-gpui'));
}

function buildOverlayHelper() {
  const manifest = resolve(nativeDir, 'overlay-wlr/Cargo.toml');
  if (!existsSync(manifest)) return skip('rp-overlay-wlr', `${manifest} not found`);
  if (!has('pkg-config', ['--exists', 'gtk+-3.0', 'gtk-layer-shell-0', 'webkit2gtk-4.1'])) {
    return skip('rp-overlay-wlr', 'gtk+-3.0 / gtk-layer-shell-0 / webkit2gtk-4.1 development libraries not found (pkg-config)');
  }
  cargoBuild('rp-overlay-wlr', manifest, resolve(appDir, 'resources/bin/rp-overlay-wlr'));
}

function buildDaemon() {
  const daemonDir = resolve(nativeDir, 'rpchatd');
  const manifest = resolve(daemonDir, 'Cargo.toml');
  if (!existsSync(manifest)) return skip('rpchatd', `${manifest} not found`);
  cargoBuild('rpchatd', manifest, resolve(appDir, 'resources/bin/rpchatd'), [versionOf(process.env.CLANG || 'clang', ['--version'])]);

  // Installer and its support files, shipped flat under resources/system/.
  const systemDir = resolve(appDir, 'resources/system');
  mkdirSync(systemDir, { recursive: true });
  const distDir = resolve(daemonDir, 'dist');
  const files = readdirSync(distDir).map((f) => join(distDir, f));
  files.push(resolve(daemonDir, 'install.sh'), resolve(daemonDir, 'README.md'));
  // install.sh installs one icon per hicolor size directory, so ship every size it looks for; the
  // names it expects are rpchat.png (512) and rpchat-<size>.png.
  const icon = resolve(appDir, 'build/icon.png');
  if (existsSync(icon)) copyFileSync(icon, join(systemDir, 'rpchat.png'));
  for (const size of [128, 64, 48, 32]) {
    const sized = resolve(appDir, `build/icon-${size}.png`);
    if (existsSync(sized)) copyFileSync(sized, join(systemDir, `rpchat-${size}.png`));
  }
  for (const src of files) {
    const dst = join(systemDir, src.split('/').pop());
    copyFileSync(src, dst);
    if (dst.endsWith('.sh')) chmodSync(dst, 0o755);
  }
  console.log(`[build-native] copied ${files.length} installer file(s) to ${systemDir}`);
}

function buildTsnet() {
  const tsnetDir = resolve(nativeDir, 'rp-tsnet');
  if (!existsSync(join(tsnetDir, 'go.mod'))) return skip('rp-tsnet', `${tsnetDir}/go.mod not found`);
  if (!has('go', ['version'])) return skip('rp-tsnet', 'go is not on PATH (install Go to bundle app-local Tailnet)');
  const target = resolve(appDir, 'resources/bin/rp-tsnet');
  mkdirSync(dirname(target), { recursive: true });
  console.log('[build-native] go build (rp-tsnet, static userspace Tailnet)');
  try {
    execFileSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', target, '.'], {
      cwd: tsnetDir,
      stdio: 'inherit',
      env: { ...process.env, CGO_ENABLED: '0', GOTOOLCHAIN: process.env.GOTOOLCHAIN ?? 'auto' },
    });
  } catch (err) {
    console.error(`[build-native] go build failed for rp-tsnet: ${err.message}`);
    process.exit(1);
  }
  chmodSync(target, 0o755);
  const serverTarget = resolve(appDir, '../server/bin/rp-tsnet');
  mkdirSync(dirname(serverTarget), { recursive: true });
  copyFileSync(target, serverTarget);
  chmodSync(serverTarget, 0o755);
  console.log(`[build-native] copied rp-tsnet to ${target} and ${serverTarget}`);
}

if (process.platform !== 'linux') {
  skip('rp-media-gpui, rp-overlay-wlr and rpchatd', `only built on Linux (this is ${process.platform})`);
} else {
  if (!has('cargo', ['--version'])) {
    skip('rp-media-gpui, rp-overlay-wlr and rpchatd', 'cargo is not on PATH (install Rust to build the native helpers)');
  } else {
    buildMediaHelper();
    buildOverlayHelper();
    buildDaemon();
  }
  buildTsnet();
}
// Only after a complete run: a part that was skipped must not lose its cached binary.
if (!failed && !skipped) pruneCache();
process.exit(failed ? 1 : 0);
