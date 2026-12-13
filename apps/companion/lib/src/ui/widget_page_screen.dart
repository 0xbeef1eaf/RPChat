/// A pack widget's HTML page, full screen ([PageHost] in a web view), and the list of every page
/// the app has ("Widgets").
///
/// The web view runs the page's scripts and nothing else: the page comes from the app's own
/// loopback page server with a Content-Security-Policy that allows no network; file and content
/// access, geolocation, camera and microphone are off; the page cannot leave itself; and its only
/// way out is the bridge's `parent.postMessage`.
library;

import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:webview_flutter/webview_flutter.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';

import '../abilities/widget_pages.dart';
import '../widget_page/page_assets.dart';
import '../widget_page/page_host.dart';
import 'common.dart';

/// Builds the web view of a page; tests give one without the platform.
typedef PageViewBuilder = ({WidgetPageView view, Widget widget}) Function(PageHost Function() host);

/// Opens page [id] on [nav], over whatever is open (the newest request wins).
void openWidgetPage(NavigatorState nav, String id) {
  nav.popUntil((r) => r.settings.name != WidgetPageScreen.routeName);
  nav.push(MaterialPageRoute<void>(settings: const RouteSettings(name: WidgetPageScreen.routeName), builder: (_) => WidgetPageScreen(pageId: id)));
}

class WidgetPageScreen extends StatefulWidget {
  const WidgetPageScreen({super.key, required this.pageId, this.viewBuilder});

  static const routeName = 'widget-page';
  final String pageId;
  final PageViewBuilder? viewBuilder;

  @override
  State<WidgetPageScreen> createState() => _WidgetPageScreenState();
}

class _WidgetPageScreenState extends State<WidgetPageScreen> {
  PageHost? _host;
  Widget? _view;
  WidgetPage? _page;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_host != null) return;
    final core = CompanionScope.of(context);
    final pages = core.widgetPages;
    if (pages == null) return _close();
    late final PageHost host;
    final built = (widget.viewBuilder ?? _webView)(() => host);
    host = PageHost(
      pages: pages,
      server: core.pageServer,
      view: built.view,
      pageId: widget.pageId,
      screenWidth: MediaQuery.sizeOf(context).width,
      onEnd: _close,
    );
    _host = host;
    _view = built.widget;
    _page = pages.page(widget.pageId);
    unawaited(host.start().then((ok) {
      if (!ok) _close();
    }));
  }

  /// The page went (or never was): this screen goes, wherever it is in the stack.
  void _close() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final route = ModalRoute.of(context);
      if (route != null && route.isActive) Navigator.of(context).removeRoute(route);
    });
  }

  @override
  void dispose() {
    unawaited(_host?.end());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final page = _host?.page ?? _page;
    final ref = page?.characterRef;
    final name = ref == null ? null : core.chat.character(ref)?.name ?? page?.who;
    return Scaffold(
      appBar: AppBar(
        leading: IconButton(key: const Key('close-widget-page'), tooltip: 'Close', icon: const Icon(Icons.close), onPressed: () => Navigator.of(context).maybePop()),
        titleSpacing: 0,
        title: Row(children: [
          if (ref != null) CharacterAvatar(characterRef: ref, radius: 16),
          const SizedBox(width: 10),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
              Text(page?.label ?? 'Widget', maxLines: 1, overflow: TextOverflow.ellipsis),
              if (name != null) Text(name, maxLines: 1, overflow: TextOverflow.ellipsis, style: Theme.of(context).textTheme.bodySmall),
            ]),
          ),
        ]),
        actions: const [StopButton()],
      ),
      body: SafeArea(top: false, child: _view ?? const SizedBox.shrink()),
    );
  }
}

/// The real web view, locked down (see the library comment).
({WidgetPageView view, Widget widget}) _webView(PageHost Function() host) {
  final c = WebViewController();
  unawaited(() async {
    await c.setJavaScriptMode(JavaScriptMode.unrestricted);
    await c.addJavaScriptChannel(bridgeChannel, onMessageReceived: (m) => unawaited(host().fromPage(m.message)));
    await c.setNavigationDelegate(NavigationDelegate(
      onNavigationRequest: (r) => host().allowNavigation(r.url, mainFrame: r.isMainFrame) ? NavigationDecision.navigate : NavigationDecision.prevent,
      onPageFinished: (url) => unawaited(host().loaded(url)),
    ));
    final p = c.platform;
    if (p is AndroidWebViewController) {
      await p.setAllowFileAccess(false);
      await p.setAllowContentAccess(false);
      await p.setGeolocationEnabled(false);
      await p.setMediaPlaybackRequiresUserGesture(false);
      // The page's viewport (its width, scaled to the screen) is honoured.
      await p.setUseWideViewPort(true);
      await p.setOnPlatformPermissionRequest((r) => unawaited(r.deny()));
      await p.setOnShowFileSelector((_) async => const <String>[]);
    }
  }());
  return (view: _ControllerView(c), widget: WebViewWidget(controller: c));
}

class _ControllerView implements WidgetPageView {
  _ControllerView(this.c);
  final WebViewController c;

  @override
  Future<void> load(Uri url) => c.loadRequest(url);

  @override
  Future<void> run(String js) => c.runJavaScript(js);
}

/// Every page the app has, newest first; [characterRef] narrows it to one character.
class WidgetPagesScreen extends StatelessWidget {
  const WidgetPagesScreen({super.key, this.characterRef});
  final String? characterRef;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final pages = core.widgetPages;
    return Scaffold(
      appBar: companionAppBar(context, title: Text(characterRef == null ? 'Widgets' : '${core.chat.character(characterRef!)?.name ?? characterRef} · Widgets')),
      body: pages == null
          ? const _NoPages()
          : ListenableBuilder(
              listenable: Listenable.merge([pages, core.chat]),
              builder: (context, _) {
                final list = [for (final p in pages.visible.reversed) if (characterRef == null || p.characterRef == characterRef) p];
                if (list.isEmpty) return const _NoPages();
                return ListView(children: [
                  for (final p in list)
                    ListTile(
                      key: Key('widget-page-${p.key}'),
                      leading: CharacterAvatar(characterRef: p.characterRef),
                      title: Text(p.label),
                      subtitle: Text(core.chat.character(p.characterRef)?.name ?? p.who ?? p.characterRef),
                      trailing: const Icon(Icons.open_in_full),
                      onTap: () => openWidgetPage(Navigator.of(context), p.id),
                    ),
                ]);
              },
            ),
    );
  }
}

class _NoPages extends StatelessWidget {
  const _NoPages();

  @override
  Widget build(BuildContext context) => const Center(
        child: Padding(
          padding: EdgeInsets.all(24),
          child: Text('No widget pages yet. A character can open one here when its pack shows a widget with a phone page.', textAlign: TextAlign.center),
        ),
      );
}
