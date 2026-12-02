import 'package:flutter/material.dart';

import '../store.dart';
import 'login_screen.dart';
import 'start_screen.dart';
import 'trip_screen.dart';

class ConductorApp extends StatelessWidget {
  const ConductorApp({super.key, required this.store});
  final ConductorStore store;

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'iTicket Conductor',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(colorSchemeSeed: const Color(0xFF0A6E4F), useMaterial3: true),
      darkTheme: ThemeData(colorSchemeSeed: const Color(0xFF3EC28F), brightness: Brightness.dark, useMaterial3: true),
      home: ListenableBuilder(
        listenable: store,
        builder: (context, _) {
          if (store.token == null) return LoginScreen(store: store);
          if (store.trip == null) return StartScreen(store: store);
          return TripScreen(store: store);
        },
      ),
    );
  }
}

void showError(BuildContext context, Object error) {
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(error.toString()), backgroundColor: Theme.of(context).colorScheme.error));
}

void showNotice(BuildContext context, String text) {
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(text)));
}
