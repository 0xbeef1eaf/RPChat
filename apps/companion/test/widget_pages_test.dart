// Pack widget pages (sdk.widgets phone.page): kept by the widget ability, served from the app's
// loopback page server, and talked to through the bridge.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:companion/src/abilities/ability.dart';
import 'package:companion/src/abilities/widget.dart';
import 'package:companion/src/abilities/widget_pages.dart';
import 'package:companion/src/chat/blob_cache.dart';
import 'package:companion/src/store/store.dart';
import 'package:companion/src/widget_page/asset_http.dart';
import 'package:companion/src/widget_page/page_assets.dart';
import 'package:companion/src/widget_page/page_host.dart';
import 'package:companion/src/widget_page/page_server.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'home_widget_test.dart' show FakeHomeWidget;

Map<String, Object?> pageArgs({String id = 'pw:1', int rev = 5, String ref = 'p/luna', String html = '<p>hi</p>', int? width}) => {
      'characterRef': ref,
      'id': id,
      'key': 'feed',
      'rev': rev,
      'who': 'Luna',
      'title': 'Feed',
      'html': html,
      'width': ?width,
    };

class FakeView implements WidgetPageView {
  final loads = <Uri>[];
  final scripts = <String>[];

  @override
  Future<void> load(Uri url) async => loads.add(url);

  @override
  Future<void> run(String js) async => scripts.add(js);

  /// The message a `__rpchatDeliver` call hands the page.
  Object? delivered(int i) {
    final m = RegExp(r'__rpchatDeliver\((".*")\);$').firstMatch(scripts[i])!;
    return jsonDecode(jsonDecode(m.group(1)!) as String);
  }
}

void main() {
  late Directory tmp;
  late MemoryDocStore docs;
  late List<EventData> events;
  late Set<String> allowed;
  late List<String> prefetched;
  var now = 1000;

  WidgetPages pages() => WidgetPages(
        docs: docs,
        allowed: allowed.contains,
        sendEvent: (e, {id}) async => events.add(e),
        now: () => now,
        prefetch: (id) async => prefetched.add(id),
      );
  Matcher code(String c) => throwsA(isA<AbilityError>().having((e) => e.code, 'code', c));

  setUp(() async {
    tmp = await Directory.systemTemp.createTemp('widget-pages-test');
    docs = MemoryDocStore();
    events = [];
    allowed = {'p/luna'};
    prefetched = [];
    now = 1000;
  });
  tearDown(() => tmp.delete(recursive: true));

  group('page storage', () {
    test('keeps pages across a restart, skips stale versions, and syncs like the cards', () async {
      final p = pages();
      expect(await p.call('pageSet', pageArgs(html: '<img src="rpchat-asset://home/images/a%20b.png"><img src="rpchat-asset://pack/media/x.mp4">', width: 400)), {'kept': true});
      expect(p.page('pw:1')!.width, 400);
      // Its pictures and videos are fetched ahead, for this character only.
      // Pictures only: videos stream when the page plays them.
      expect(prefetched, ['home:p%2Fluna/images/a b.png']);
      await p.call('pageSet', pageArgs(rev: 4, html: '<p>older</p>'));
      expect(p.page('pw:1')!.html, contains('images'));

      final again = pages();
      await again.load();
      expect(again.page('pw:1')!.label, 'Feed');
      expect(await again.call('pageRetain', {
        'keep': [
          {'id': 'pw:1', 'rev': 5},
          {'id': 'pw:2', 'rev': 1},
        ],
      }), {'have': ['pw:1']});
      expect(await again.call('pageRetain', {'keep': <Object?>[]}), {'have': <String>[]});
      expect(again.all, isEmpty);
    });

    test('checks what it is given', () async {
      final p = pages();
      expect(() => p.call('pageSet', {...pageArgs(), 'html': ''}), code(ErrorCodes.invalidArgument));
      expect(() => p.call('pageSet', {...pageArgs(), 'html': 'x' * (pageHtmlMax + 1)}), code(ErrorCodes.invalidArgument));
      expect(() => p.call('pageSet', pageArgs(width: 100)), code(ErrorCodes.invalidArgument));
      expect(() => p.call('pageSet', pageArgs(ref: 'noslash')), code(ErrorCodes.invalidArgument));
      expect(() => p.call('pageNope', {}), code(ErrorCodes.capabilityUnknown));
    });

    test('delivers a message only to the open page of a character that may show it', () async {
      final p = pages();
      await p.call('pageSet', pageArgs());
      final got = <Object?>[];
      expect(await p.call('pagePost', {'id': 'pw:1', 'message': 1}), {'open': false});
      p.attach('pw:1', got.add);
      expect(await p.call('pagePost', {'id': 'pw:1', 'message': {'posts': []}}), {'open': true});
      expect(await p.call('pagePost', {'id': 'pw:2', 'message': 1}), {'open': false});
      expect(() => p.call('pagePost', {'id': 'pw:1', 'message': 'x' * 20000}), code(ErrorCodes.invalidArgument));
      allowed.clear();
      expect(await p.call('pagePost', {'id': 'pw:1', 'message': 2}), {'open': false});
      expect(p.visible, isEmpty);
      expect(got, [{'posts': []}]);
      p.detach('pw:1');
    });

    test('sends what the page posts as widget-page-message, within the size limit', () async {
      final p = pages();
      await p.call('pageSet', pageArgs());
      expect(await p.send('pw:1', {'kind': 'feed', 'action': 'ready'}), isTrue);
      expect(await p.send('pw:1', {'big': 'x' * 20000}), isFalse);
      expect(await p.send('pw:9', 1), isFalse);
      final e = events.single as WidgetPageMessageEventData;
      expect(e.toJson(), {'id': 'pw:1', 'message': {'kind': 'feed', 'action': 'ready'}});
    });

    test('Stop clears every page; the same version does not come back, a newer one does', () async {
      final p = pages();
      await p.call('pageSet', pageArgs());
      p.requestOpen('pw:1');
      expect(p.openRequest.value, 'pw:1');
      await p.clear(remember: true);
      expect(p.all, isEmpty);
      expect(p.openRequest.value, isNull);
      await p.call('pageSet', pageArgs());
      expect(p.all, isEmpty);
      expect(await p.call('pageRetain', {
        'keep': [
          {'id': 'pw:1', 'rev': 5},
        ],
      }), {'have': ['pw:1']});
      await p.call('pageSet', pageArgs(rev: 6));
      expect(p.page('pw:1')!.rev, 6);
    });
  });

  group('the widget ability', () {
    late FakeHomeWidget home;
    var on = true;
    WidgetAbility ability() => WidgetAbility(
          home: home,
          on: () => on,
          neutral: () => false,
          docs: docs,
          fetchBlob: (_, _) async => null,
          sendEvent: (e, {id}) async => events.add(e),
          now: () => now,
          allowed: allowed.contains,
        );
    setUp(() {
      home = FakeHomeWidget(Directory('${tmp.path}/widget'));
      on = true;
    });

    test('routes the page methods, refuses a page while switched off, and drops the page with its widget', () async {
      final w = ability();
      await w.start();
      await w.call('packSet', {'characterRef': 'p/luna', 'id': 'pw:1', 'key': 'feed', 'rev': 5, 'title': 'Feed', 'page': true});
      expect(home.packs.single.page, isTrue);
      expect(home.packs.single.toJson()['page'], isTrue);
      await w.call('pageSet', pageArgs());
      expect(w.pages.page('pw:1'), isNotNull);
      await w.call('packRemove', {'id': 'pw:1'});
      expect(w.pages.all, isEmpty);
      on = false;
      expect(() => w.call('pageSet', pageArgs()), code(ErrorCodes.permissionDenied));
      expect(await w.call('pageRetain', {'keep': <Object?>[]}), {'have': <String>[]});
    });

    test('a tap on a placed widget with a page asks the app to open it; Stop clears the pages', () async {
      final w = ability();
      home.queuedOpen = 'pw:1';
      await docs.write('phone-widget-pages', {
        'pages': [
          {...pageArgs(), 'setAt': 1},
        ],
      });
      await w.start();
      expect(w.pages.openRequest.value, 'pw:1');
      w.pages.openRequest.value = null;
      home.openListener!('pw:1');
      expect(w.pages.openRequest.value, 'pw:1');
      home.openListener!('pw:gone');
      expect(w.pages.openRequest.value, 'pw:1');
      await w.onSafeStop();
      expect(w.pages.all, isEmpty);
    });
  });

  group('asset URLs and the page HTML', () {
    test('only safe paths to pictures and videos of the page character', () {
      expect(decodeAssetPath('images/a%20b.png'), 'images/a b.png');
      expect(decodeAssetPath('media/clip.MP4'), 'media/clip.MP4');
      for (final bad in ['../x.png', 'a/../x.png', 'a/%2E%2E/x.png', 'a%2Fb.png', 'a%5Cb.png', 'notes.txt', 'page.html', '', 'a//b.png', '%E0%A4%A.png']) {
        expect(decodeAssetPath(bad), isNull, reason: bad);
      }
      expect(pageAssetBlobId('p/luna', 'home', 'images/a.png'), 'home:p%2Fluna/images/a.png');
      expect(pageAssetBlobId('p/luna', 'pack', 'media/x.png'), 'pack:p/media/x.png');
      expect(pageAssetBlobId('p/luna', 'other', 'x.png'), isNull);
    });

    test('points asset URLs at the page server, in HTML and in messages', () {
      const base = 'http://127.0.0.1:5/t/';
      expect(localizeAssetUrls('url(rpchat-asset://home/a.png)', base), 'url(http://127.0.0.1:5/t/home/a.png)');
      expect(localizeMessage({'rpchat-asset://k': ['rpchat-asset://pack/b.png', 3, null]}, base), {
        'rpchat-asset://k': ['http://127.0.0.1:5/t/pack/b.png', 3, null],
      });
    });

    test('puts the viewport and the bridge before the page scripts, keeping standards mode', () {
      final withHead = renderPageHtml('<!doctype html><html><head><title>x</title></head><body><img src="rpchat-asset://home/a.png"></body></html>', base: 'B/', viewport: 'width=400, initial-scale=1.0000');
      expect(withHead, startsWith('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=400, initial-scale=1.0000"><script>'));
      expect(withHead, contains('<img src="B/home/a.png">'));
      expect(withHead, contains(bridgeChannel));
      expect(renderPageHtml('<!DOCTYPE html><p>x</p>', base: 'B/', viewport: 'v'), startsWith('<!DOCTYPE html><meta charset="utf-8">'));
      expect(renderPageHtml('<p>x</p>', base: 'B/', viewport: 'v'), startsWith('<meta charset="utf-8">'));
      expect(viewportContent(null, 400), 'width=device-width, initial-scale=1');
      expect(viewportContent(800, 400), 'width=800, initial-scale=0.5000');
    });
  });

  group('the page server', () {
    late PageServer server;
    late Map<String, File> files;
    late List<String> asked;
    late HttpClient client;

    setUp(() async {
      files = {};
      asked = [];
      server = PageServer(fetch: (id) async {
        asked.add(id);
        return files[id];
      });
      client = HttpClient();
      final clip = File('${tmp.path}/clip.mp4');
      await clip.writeAsBytes(List<int>.generate(1000, (i) => i % 256));
      files['home:p%2Fluna/videos/clip.mp4'] = clip;
    });
    tearDown(() async {
      client.close(force: true);
      await server.stop();
    });

    Future<HttpClientResponse> get(Uri url, {String method = 'GET', Map<String, String> headers = const {}}) async {
      final req = await client.openUrl(method, url);
      headers.forEach(req.headers.set);
      return req.close();
    }

    test('serves the page with its CSP, and the page character assets with byte ranges', () async {
      final s = await server.open('p/luna', (base) => '<video src="${base}home/videos/clip.mp4"></video>');
      expect(s.url.host, '127.0.0.1');
      final page = await get(s.url);
      expect(page.statusCode, 200);
      expect(page.headers.value('content-security-policy'), pageCsp);
      expect(page.headers.value('cache-control'), 'no-store');
      expect(await utf8.decodeStream(page), '<video src="${s.base}home/videos/clip.mp4"></video>');

      final whole = await get(Uri.parse('${s.base}home/videos/clip.mp4'));
      expect(whole.statusCode, 200);
      expect(whole.headers.contentType?.mimeType, 'video/mp4');
      expect(whole.headers.value('accept-ranges'), 'bytes');
      expect((await whole.fold<List<int>>([], (a, b) => a..addAll(b))).length, 1000);

      final part = await get(Uri.parse('${s.base}home/videos/clip.mp4'), headers: {'range': 'bytes=10-19'});
      expect(part.statusCode, 206);
      expect(part.headers.value('content-range'), 'bytes 10-19/1000');
      expect(await part.fold<List<int>>([], (a, b) => a..addAll(b)), List<int>.generate(10, (i) => 10 + i));
      final tail = await get(Uri.parse('${s.base}home/videos/clip.mp4'), headers: {'range': 'bytes=-5'});
      expect(tail.headers.value('content-range'), 'bytes 995-999/1000');
      await tail.drain<void>();
      final past = await get(Uri.parse('${s.base}home/videos/clip.mp4'), headers: {'range': 'bytes=2000-'});
      expect(past.statusCode, 416);
      await past.drain<void>();
      expect(asked.toSet(), {'home:p%2Fluna/videos/clip.mp4'});
    });

    test('answers nothing else: other tokens, unsafe paths, other files, other methods and hosts, a closed page', () async {
      final s = await server.open('p/luna', (_) => '<p>');
      Future<int> status(String url, {String method = 'GET', Map<String, String> headers = const {}}) async {
        final r = await get(Uri.parse(url), method: method, headers: headers);
        await r.drain<void>();
        return r.statusCode;
      }

      final origin = 'http://127.0.0.1:${server.port}';
      expect(await status('$origin/nope/page'), 404);
      expect(await status('$origin/'), 404);
      expect(await status('${s.base}home/..%2F..%2Fsecret.png'), 404);
      expect(await status('${s.base}home/notes.txt'), 404);
      expect(await status('${s.base}other/x.png'), 404);
      expect(await status('${s.base}home/missing.png'), 404);
      expect(await status('${s.base}page', method: 'POST'), 403);
      expect(await status('${s.base}page', headers: {'host': 'evil.example:${server.port}'}), 403);
      // Assets are always the page character's: no ref in the URL to change.
      expect(asked, ['home:p%2Fluna/missing.png']);
      await server.close(s);
      expect(server.port, isNull);
    });

    group('assets over the server /blob route', () {
      // The server's /blob route, as apps/server blob-http.ts answers it.
      final video = List<int>.generate(5 * 1024 * 1024 + 123, (i) => (i * 7) % 251);
      final picture = List<int>.generate(3000, (i) => (i * 3) % 256);
      late HttpServer origin;
      late List<(String, String?, String?)> seen;
      late bool hasRoute;
      late List<String> fetched;
      late AssetHttp http;
      late PageServer pages;

      List<int>? bodyOf(String path) {
        if (path == '/blob/${Uri.encodeComponent(blobWireId('pack:p/media/video/long.mp4'))}') return video;
        if (path == '/blob/${Uri.encodeComponent(blobWireId('home:p%2Fluna/images/a.png'))}') return picture;
        return null;
      }

      setUp(() async {
        seen = [];
        hasRoute = true;
        fetched = [];
        origin = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
        origin.listen((req) async {
          final res = req.response;
          seen.add((req.uri.path, req.headers.value('authorization'), req.headers.value('range')));
          final data = bodyOf(req.uri.path);
          if (!hasRoute || data == null) {
            res.statusCode = 404;
            res.headers.contentType = ContentType.text;
            res.write(hasRoute ? 'Not found' : 'rpchat server');
            return res.close();
          }
          final m = RegExp(r'bytes=(\d+)-(\d*)').firstMatch(req.headers.value('range') ?? '');
          final start = m == null ? 0 : int.parse(m.group(1)!);
          final end = m == null || m.group(2)!.isEmpty ? data.length - 1 : int.parse(m.group(2)!);
          res.statusCode = m == null ? 200 : 206;
          res.headers
            ..contentType = ContentType.binary
            ..set('accept-ranges', 'bytes')
            ..set('etag', '"v1"')
            ..set('cache-control', 'private, no-cache');
          if (m != null) res.headers.set('content-range', 'bytes $start-$end/${data.length}');
          res.contentLength = end - start + 1;
          if (req.method != 'HEAD') res.add(data.sublist(start, end + 1));
          await res.close();
        });
        http = AssetHttp(target: () => AssetHttpTarget(base: Uri.parse('http://127.0.0.1:${origin.port}'), token: 'tok'));
        pages = PageServer(
          fetch: (id) async {
            fetched.add(id);
            return files[id];
          },
          cached: (id) => id.endsWith('cached.mp4') ? files['home:p%2Fluna/videos/clip.mp4'] : null,
          proxy: http.open,
        );
      });
      tearDown(() async {
        http.close();
        await pages.stop();
        await origin.close(force: true);
      });

      Future<List<int>> body(HttpClientResponse r) => r.fold<List<int>>([], (a, b) => a..addAll(b));

      test('every asset goes to the server as the web view asks for it, Range and all', () async {
        final s = await pages.open('p/luna', (_) => '<p>');
        final url = Uri.parse('${s.base}pack/media/video/long.mp4');
        final first = await get(url, headers: {'range': 'bytes=0-'});
        expect(first.statusCode, 206);
        expect(first.headers.contentType?.mimeType, 'video/mp4');
        expect(first.headers.value('accept-ranges'), 'bytes');
        expect(first.headers.value('content-range'), 'bytes 0-${video.length - 1}/${video.length}');
        expect(first.headers.value('etag'), '"v1"');
        expect(first.headers.value('content-security-policy'), pageCsp);
        expect(first.headers.contentLength, video.length);
        expect(await body(first), video);
        final seek = await get(url, headers: {'range': 'bytes=3000000-3000099'});
        expect(seek.statusCode, 206);
        expect(await body(seek), video.sublist(3000000, 3000100));
        // A picture too, whole.
        final pic = await get(Uri.parse('${s.base}home/images/a.png'));
        expect(pic.statusCode, 200);
        expect(pic.headers.contentType?.mimeType, 'image/png');
        expect(pic.headers.value('cache-control'), 'private, no-cache');
        expect(await body(pic), picture);
        expect(seen.map((x) => x.$2).toSet(), {'Bearer tok'});
        expect(seen.map((x) => x.$3), ['bytes=0-', 'bytes=3000000-3000099', null]);
        expect(fetched, isEmpty);
        // One the server does not have is not found, and not fetched another way.
        final gone = await get(Uri.parse('${s.base}pack/media/video/gone.mp4'));
        expect(gone.statusCode, 404);
        await gone.drain<void>();
      });

      test('one already whole in the cache is served from disk', () async {
        final s = await pages.open('p/luna', (_) => '<p>');
        final cached = await get(Uri.parse('${s.base}home/videos/cached.mp4'), headers: {'range': 'bytes=10-19'});
        expect(cached.statusCode, 206);
        expect(await body(cached), List<int>.generate(10, (i) => 10 + i));
        expect(seen, isEmpty);
      });

      test('a server without the route: the blob is fetched whole the old way, and the route is not asked again', () async {
        hasRoute = false;
        final s = await pages.open('p/luna', (_) => '<p>');
        final r = await get(Uri.parse('${s.base}home/videos/clip.mp4'), headers: {'range': 'bytes=10-19'});
        expect(r.statusCode, 206);
        expect(await body(r), List<int>.generate(10, (i) => 10 + i));
        await (await get(Uri.parse('${s.base}home/videos/clip.mp4'))).drain<void>();
        expect(seen.length, 1);
        expect(fetched, ['home:p%2Fluna/videos/clip.mp4', 'home:p%2Fluna/videos/clip.mp4']);
      });

      test('downloads a whole blob for the cache, picking up where it stopped', () async {
        final part = File('${tmp.path}/a.part');
        expect(await http.download('home:p%2Fluna/images/a.png', part), AssetDownload.done);
        expect(await part.readAsBytes(), picture);
        await part.writeAsBytes(picture.sublist(0, 1000));
        seen.clear();
        expect(await http.download('home:p%2Fluna/images/a.png', part), AssetDownload.done);
        expect(seen.single.$3, 'bytes=1000-');
        expect(await part.readAsBytes(), picture);
        expect(await http.download('home:p%2Fluna/images/none.png', File('${tmp.path}/b.part')), AssetDownload.missing);
        hasRoute = false;
        expect(await http.download('home:p%2Fluna/images/a.png', File('${tmp.path}/c.part')), AssetDownload.unsupported);
        final offline = AssetHttp(target: () => null);
        expect(await offline.download('home:p%2Fluna/images/a.png', File('${tmp.path}/d.part')), AssetDownload.failed);
      });

      test('the blob cache uses the route, and the socket only for a server without it', () async {
        final cache = BlobCache(Directory('${tmp.path}/blobs'));
        final asked = <String>[];
        cache
          ..http = http.download
          ..request = (id, offset) async {
            asked.add(id);
            return true;
          };
        final f = await cache.get('home:p%2Fluna/images/a.png');
        expect(await f!.readAsBytes(), picture);
        expect(asked, isEmpty);
        expect(await cache.get('home:p%2Fluna/images/none.png', timeout: const Duration(milliseconds: 200)), isNull);
        expect(asked, isEmpty);
        hasRoute = false;
        unawaited(cache.get('pack:p/media/video/long.mp4', timeout: const Duration(milliseconds: 200)));
        for (var i = 0; i < 100 && asked.isEmpty; i++) {
          await Future<void>.delayed(const Duration(milliseconds: 5));
        }
        expect(asked, [blobWireId('pack:p/media/video/long.mp4')]);
        await cache.close();
      });
    });

    test('parses byte ranges', () {
      expect(parseRange('bytes=0-', 10), (0, 9));
      expect(parseRange('bytes=3-100', 10), (3, 9));
      expect(parseRange('bytes=-3', 10), (7, 9));
      expect(parseRange('bytes=5-2', 10), isNull);
      expect(parseRange('bytes=10-', 10), isNull);
      expect(parseRange('bytes=-0', 10), isNull);
      expect(parseRange('items=0-1', 10), isNull);
    });
  });

  group('the page host (bridge)', () {
    test('loads the page, queues messages until it loaded, carries messages both ways, and stays on the page', () async {
      final p = pages();
      await p.call('pageSet', pageArgs(html: '<img src="rpchat-asset://home/a.png">', width: 800));
      final server = PageServer(fetch: (_) async => null);
      final view = FakeView();
      var ended = 0;
      final host = PageHost(pages: p, server: server, view: view, pageId: 'pw:1', screenWidth: 400, onEnd: () => ended++);
      expect(await host.start(), isTrue);
      final s = host.session!;
      expect(view.loads, [s.url]);
      expect(s.html, contains('content="width=800, initial-scale=0.5000"'));
      expect(s.html, contains('<img src="${s.base}home/a.png">'));

      // A message before the page loaded waits for it.
      expect(await p.call('pagePost', {'id': 'pw:1', 'message': {'url': 'rpchat-asset://home/b.png'}}), {'open': true});
      expect(view.scripts, isEmpty);
      await host.loaded('${s.url}#top');
      expect(view.delivered(0), {'url': '${s.base}home/b.png'});

      expect(await host.fromPage(jsonEncode({'kind': 'feed', 'action': 'ready'})), isTrue);
      expect(await host.fromPage('not json'), isFalse);
      expect((events.single as WidgetPageMessageEventData).message, {'kind': 'feed', 'action': 'ready'});

      expect(host.allowNavigation(s.url.toString(), mainFrame: true), isTrue);
      expect(host.allowNavigation('https://example.com/', mainFrame: true), isFalse);
      expect(host.allowNavigation('${s.base}home/a.png', mainFrame: true), isFalse);
      expect(host.allowNavigation('file:///sdcard/x', mainFrame: true), isFalse);
      expect(host.allowNavigation('about:blank', mainFrame: false), isTrue);
      expect(host.allowNavigation('data:text/html,x', mainFrame: false), isTrue);
      expect(host.allowNavigation('https://example.com/', mainFrame: false), isFalse);

      // New HTML loads the page again; the page going ends the host.
      await p.call('pageSet', pageArgs(rev: 6, html: '<p>new</p>'));
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(view.loads, hasLength(2));
      expect(host.session!.html, contains('<p>new</p>'));
      await p.remove('pw:1');
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(ended, 1);
      expect(await p.call('pagePost', {'id': 'pw:1', 'message': 1}), {'open': false});
      await server.stop();
    });

    test('a chat button opens its page with a message, posted once the page loaded', () async {
      final p = pages();
      await p.call('pageSet', pageArgs());
      expect(p.requestOpen('pw:9', message: {'tab': 'customs'}, withMessage: true), isFalse, reason: 'no such page');
      expect(p.requestOpen('pw:1', message: {'tab': 'customs'}, withMessage: true), isTrue);
      expect(p.openRequest.value, 'pw:1');
      final server = PageServer(fetch: (_) async => null);
      final view = FakeView();
      final host = PageHost(pages: p, server: server, view: view, pageId: 'pw:1', screenWidth: 400);
      expect(await host.start(), isTrue);
      expect(view.scripts, isEmpty);
      await host.loaded(host.session!.url.toString());
      expect(view.delivered(0), {'tab': 'customs'});
      // Taken once: opening it again (the home-screen widget) posts nothing.
      expect(p.takeOpening('pw:1'), isNull);
      await host.end();
      await server.stop();
    });

    test('does not open a page of a character that is switched off', () async {
      final p = pages();
      await p.call('pageSet', pageArgs(ref: 'p/aria'));
      final host = PageHost(pages: p, server: PageServer(fetch: (_) async => null), view: FakeView(), pageId: 'pw:1', screenWidth: 400);
      expect(await host.start(), isFalse);
    });
  });
}
