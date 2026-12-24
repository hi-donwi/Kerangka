import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:uidl_flutter/uidl_flutter.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final screen = await rootBundle.loadString('../frontend-screens/task-list.uidl.json');
  runApp(PolyglotTasksApp(screen: UidlParser.parse(screen)));
}

class PolyglotTasksApp extends StatelessWidget {
  const PolyglotTasksApp({super.key, required this.screen});

  final UidlDocument screen;

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Polyglot Task Hub',
      theme: ThemeData(
        colorScheme: ColorScheme.fromSeed(seedColor: Colors.teal),
        useMaterial3: true,
      ),
      home: Scaffold(
        body: SafeArea(
          // A screen can be higher than the window.
          child: SingleChildScrollView(
            child: UidlRenderer(
              document: screen,
              // No records yet: return those of your backend here. `onNavigate` is told when a
              // button leads to another screen, and `onCommand` when a form is saved.
              onQuery: (target, params) async => const [],
            ),
          ),
        ),
      ),
    );
  }
}
