import 'package:material_ui/material_ui.dart';

import 'common.dart';
import 'home_screen.dart';
import 'todo_screen.dart';

/// The main screens, as tabs: Chats and To-do. The combination lock lives inside each character's
/// settings page (and Settings → Combination lock for unpaired / emergency access).
class HomeTabs extends StatefulWidget {
  const HomeTabs({super.key});

  @override
  State<HomeTabs> createState() => _HomeTabsState();
}

class _HomeTabsState extends State<HomeTabs> {
  int _tab = 0;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return Scaffold(
      body: IndexedStack(index: _tab, children: const [HomeScreen(), TodoScreen()]),
      bottomNavigationBar: ListenableBuilder(
        listenable: core.todo,
        builder: (context, _) {
          final open = core.todo.openCount;
          return NavigationBar(
            selectedIndex: _tab,
            onDestinationSelected: (i) => setState(() => _tab = i),
            destinations: [
              const NavigationDestination(icon: Icon(Icons.chat_bubble_outline), selectedIcon: Icon(Icons.chat_bubble), label: 'Chats'),
              NavigationDestination(
                key: const Key('tab-todo'),
                icon: Badge(isLabelVisible: open > 0, label: Text('$open'), child: const Icon(Icons.checklist_outlined)),
                selectedIcon: const Icon(Icons.checklist),
                label: 'To-do',
              ),
            ],
          );
        },
      ),
    );
  }
}
