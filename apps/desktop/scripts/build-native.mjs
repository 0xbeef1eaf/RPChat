#!/usr/bin/env node
/**
 * Builds the native Linux pieces and copies them where electron-builder picks them up:
 *  - native/media-gpui  → resources/bin/rp-media-gpui (GPUI + GStreamer media overlay helper;
 *    needs GStreamer, Wayland, xkbcommon and XCB development libraries),
 *  - native/overlay-wlr → resources/bin/rp-overlay-wlr (wlr-layer-shell overlay helper; needs
 *    the GTK/WebKit development libraries),
 *  - native/rpchatd   → resources/bin/rpchatd (input lock / injection daemon; no system
 *    libraries) plus native/rpchatd/dist/* and install.sh → resources/system/,
 *  - the official Intiface Engine release (the headless Buttplug server behind the built-in toy
 *    connection), downloaded at a pinned version and checked against its sha256 →
 *    resources/bin/intiface-engine (every platform that has a pinned asset).
 * Each part skips with a notice when its toolchain is missing (exit 1 only with
 * RP_REQUIRE_NATIVE=1).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, '..');
const nativeDir = resolve(appDir, '../../native');
const require = process.env.RP_REQUIRE_NATIVE === '1';
let failed = false;

/**
 * Note what `RP_REQUIRE_NATIVE=1` means before adding a part here: the release workflow sets it, so
 * a skip that is merely a notice on a developer's machine **fails the release build**. Anything
 * added below therefore needs its toolchain in *both* ci.yml and release.yml, not just the one that
 * runs on pull requests.
 */
function skip(what, reason) {
  console.log(`[build-native] skipping ${what}: ${reason}`);
  if (require) failed = true;
}

function has(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: 'ignore' });
  return !r.error && r.status === 0;
}

function cargoBuild(name, manifest, target) {
  console.log(`[build-native] cargo build --release (${name})`);
  try {
    execFileSync('cargo', ['build', '--release', '--manifest-path', manifest], { stdio: 'inherit' });
  } catch (err) {
    console.error(`[build-native] cargo build failed for ${name}: ${err.message}`);
    process.exit(1);
  }
  const built = resolve(dirname(manifest), `target/release/${name}`);
  if (!existsSync(built)) {
    console.error(`[build-native] expected binary at ${built}`);
    process.exit(1);
  }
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
  cargoBuild('rpchatd', manifest, resolve(appDir, 'resources/bin/rpchatd'));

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

/**
 * Qwen3-TTS, the second voice engine. Upstream publishes no releases or tags — only source — so
 * there is nothing to download at runtime and the binary is built here and shipped in
 * resources/bin, where `findQwenTts` already looks. It is ~1.3 MB, so it costs the installer
 * almost nothing whether or not the user ever turns the engine on.
 *
 * Pinned to a commit rather than a branch: the flag names in `qwen-engine.ts` are this build's,
 * and a silent upstream rename would surface as a non-zero exit when a character tries to speak.
 */
const QWEN_REPO = 'https://github.com/gabriele-mastrapasqua/qwen3-tts.git';
const QWEN_COMMIT = 'e56ec7e6eabbed608b13bfbd3fba431708b2077f';

function buildQwenTts() {
  const buildDir = resolve(nativeDir, 'qwen3-tts');
  if (!has('git', ['--version'])) return skip('qwen_tts', 'git is not on PATH');
  if (!has('make', ['--version'])) return skip('qwen_tts', 'make is not on PATH');
  if (!has('cc', ['--version'])) return skip('qwen_tts', 'no C compiler on PATH');
  // The upstream Makefile's Linux branch links OpenBLAS unconditionally, so without it the build
  // gets all the way to the final link and fails there. Checked up front so the reason is legible.
  if (!has('pkg-config', ['--exists', 'openblas'])) return skip('qwen_tts', 'openblas development files not found (pkg-config)');

  try {
    if (!existsSync(join(buildDir, 'Makefile'))) {
      console.log(`[build-native] cloning qwen3-tts at ${QWEN_COMMIT}`);
      mkdirSync(buildDir, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: buildDir, stdio: 'inherit' });
      execFileSync('git', ['remote', 'add', 'origin', QWEN_REPO], { cwd: buildDir, stdio: 'inherit' });
      execFileSync('git', ['fetch', '-q', '--depth', '1', 'origin', QWEN_COMMIT], { cwd: buildDir, stdio: 'inherit' });
      execFileSync('git', ['checkout', '-q', 'FETCH_HEAD'], { cwd: buildDir, stdio: 'inherit' });
    }
    // Two overrides, both mandatory for a binary that leaves this machine.
    //
    // `SIMD=portable`: the Makefile otherwise detects the *build* host and compiles for it — a CI
    // runner with AVX-512 produced an `avx512bf16` binary, which is an illegal instruction on most
    // consumer CPUs the moment a character speaks.
    //
    // Static OpenBLAS: the Makefile links `-lopenblas`, which resolves on a machine with the dev
    // package and nowhere else. A dynamically linked build ships fine and then dies at startup
    // with `libopenblas.so.0: cannot open shared object file`. Dropping BLAS instead is not an
    // option — measured RTF 31 without it against ~2.5 with it, i.e. three minutes for a
    // six-second line.
    console.log('[build-native] make blas SIMD=portable (qwen_tts, static OpenBLAS)');
    execFileSync('make', ['blas', 'SIMD=portable', 'LDLIBS=-lm -lpthread -l:libopenblas.a -lgfortran'], {
      cwd: buildDir,
      stdio: 'inherit',
    });
  } catch (err) {
    // Never fatal by default: this engine is opt-in, and a machine without the toolchain (or
    // without the network, on a clone) should still get a working app with Pocket TTS.
    return skip('qwen_tts', err.message);
  }

  const built = join(buildDir, 'qwen_tts');
  if (!existsSync(built)) return skip('qwen_tts', `expected a binary at ${built}`);
  // Refuse to ship one that needs a library the user will not have. This is the check that was
  // missing when a dynamically linked build reached a machine without OpenBLAS and died at startup.
  // Under RP_REQUIRE_NATIVE=1 — which CI and the release both set — this fails the build rather
  // than quietly shipping something that cannot start.
  const linked = spawnSync('ldd', [built], { encoding: 'utf8' });
  const unshippable = /libopenblas|libgfortran|libquadmath|liblapack/.exec(linked.stdout ?? '');
  if (linked.status === 0 && unshippable) {
    return skip('qwen_tts', `it links ${unshippable[0]} dynamically, which most machines do not have`);
  }
  const target = resolve(appDir, 'resources/bin/qwen_tts');
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(built, target);
  chmodSync(target, 0o755);
  console.log(`[build-native] copied to ${target}`);
}

/**
 * Intiface Engine: the headless Buttplug server (BSD-3, github.com/buttplugio/buttplug, which
 * absorbed the archived intiface/intiface-engine repo). The app runs it for the built-in toy
 * connection (src/main/capabilities/toy-engine.ts, which pins the same version).
 *
 * Downloaded rather than built: upstream publishes release zips per platform, the sha256 below is
 * the digest GitHub lists for each asset, and a cargo build of the whole Buttplug workspace would
 * add minutes and a second Rust cache to every CI run for the same bytes. Bumping it means changing
 * the version here and in toy-engine.ts and all four hashes (`gh release view intiface-engine-<v>
 * -R buttplugio/buttplug --json assets`), and checking the CLI flags in `engineArgs` still exist.
 */
const TOY_ENGINE_VERSION = '5.0.4';
const TOY_ENGINE_ASSETS = {
  'linux-x64': { file: 'linux-x64', sha256: 'ea2b40eca8369e01edcaa00076315bde0d7352108d38c226b77f1818395d2e66' },
  'linux-arm64': { file: 'linux-arm64', sha256: '01536003a3075ddb896552b70d2024f19992099b9ea1aef93459f9084aacb7e2' },
  'darwin-arm64': { file: 'macos-arm64', sha256: '430fbea694cbbde60e567c2f8e01c297db040259f02e541a5bf3d2abdbdf3d0d' },
  'win32-x64': { file: 'win-x64', sha256: '29ea7051b23f7a05124e65581df48c8600070c83adc0348f0738b9ba75b58782' },
};

async function fetchToyEngine() {
  const what = 'intiface-engine';
  const asset = TOY_ENGINE_ASSETS[`${process.platform}-${process.arch}`];
  if (!asset) return skip(what, `no pinned Intiface Engine build for ${process.platform}-${process.arch} (the built-in toy connection reports it is missing; an external server still works)`);
  const exe = process.platform === 'win32' ? 'intiface-engine.exe' : 'intiface-engine';
  const target = resolve(appDir, 'resources/bin', exe);
  const stamp = resolve(appDir, 'resources/bin/.intiface-engine.sha256');
  if (existsSync(target) && existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === asset.sha256) {
    console.log(`[build-native] ${what} ${TOY_ENGINE_VERSION} already in place`);
    return;
  }
  const name = `intiface-engine-v${TOY_ENGINE_VERSION}-${asset.file}.zip`;
  const url = `https://github.com/buttplugio/buttplug/releases/download/intiface-engine-${TOY_ENGINE_VERSION}/${name}`;
  const work = mkdtempSync(join(tmpdir(), 'rp-intiface-'));
  try {
    console.log(`[build-native] downloading ${url}`);
    let res;
    for (let attempt = 1; ; attempt++) {
      try {
        res = await fetch(url);
        if (res.ok) break;
        throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        if (attempt >= 3) return skip(what, `download failed: ${err.message}`);
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
    const zip = Buffer.from(await res.arrayBuffer());
    const digest = createHash('sha256').update(zip).digest('hex');
    if (digest !== asset.sha256) {
      // Never a skip: a wrong hash is a tampered or replaced asset, not a missing toolchain.
      console.error(`[build-native] ${name}: sha256 ${digest} does not match the pinned ${asset.sha256}; refusing it`);
      process.exit(1);
    }
    const zipFile = join(work, name);
    writeFileSync(zipFile, zip);
    const out = join(work, 'x');
    mkdirSync(out);
    // unzip on Linux/macOS; Windows 10+ ships bsdtar, which reads zips.
    const extract = process.platform === 'win32' ? ['tar', ['-xf', zipFile, '-C', out]] : ['unzip', ['-q', zipFile, '-d', out]];
    if (!has(extract[0], process.platform === 'win32' ? ['--version'] : ['-v'])) return skip(what, `${extract[0]} is not on PATH (needed to unpack ${name})`);
    execFileSync(extract[0], extract[1], { stdio: 'inherit' });
    const found = [exe, join('bin', exe)].map((f) => join(out, f)).find((f) => existsSync(f));
    if (!found) return skip(what, `${name} does not contain ${exe}`);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(found, target);
    chmodSync(target, 0o755);
    writeFileSync(stamp, `${asset.sha256}\n`);
    console.log(`[build-native] ${what} ${TOY_ENGINE_VERSION} (sha256 ok) copied to ${target}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

await fetchToyEngine();
if (process.platform !== 'linux') {
  skip('rp-media-gpui, rp-overlay-wlr, rpchatd and qwen_tts', `only built on Linux (this is ${process.platform})`);
} else {
  if (!has('cargo', ['--version'])) {
    skip('rp-media-gpui, rp-overlay-wlr and rpchatd', 'cargo is not on PATH (install Rust to build the native helpers)');
  } else {
    buildMediaHelper();
    buildOverlayHelper();
    buildDaemon();
  }
  buildQwenTts();
}
process.exit(failed ? 1 : 0);
