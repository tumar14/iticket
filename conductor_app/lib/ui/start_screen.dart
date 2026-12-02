import 'package:flutter/material.dart';

import '../models.dart';
import '../store.dart';
import 'app.dart';

class StartScreen extends StatefulWidget {
  const StartScreen({super.key, required this.store});
  final ConductorStore store;

  @override
  State<StartScreen> createState() => _StartScreenState();
}

class _StartScreenState extends State<StartScreen> {
  int? _bus;
  int? _route;
  String _direction = 'outbound';
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    if (widget.store.options == null) _load();
  }

  Future<void> _load() async {
    try {
      await widget.store.loadOptionsOrResume();
    } on ActionException catch (e) {
      if (mounted) showError(context, e);
    }
  }

  Future<void> _start() async {
    setState(() => _busy = true);
    try {
      await widget.store.startTrip(busId: _bus!, routeId: _route!, direction: _direction);
    } on ActionException catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final o = widget.store.options;
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.store.user?.fullName ?? 'Start a trip'),
        actions: [IconButton(tooltip: 'Sign out', icon: const Icon(Icons.logout), onPressed: widget.store.logout)],
      ),
      body: o == null
          ? Center(child: Column(mainAxisSize: MainAxisSize.min, children: [const CircularProgressIndicator(), const SizedBox(height: 16), TextButton(onPressed: _load, child: const Text('Retry'))]))
          : ListView(
              padding: const EdgeInsets.all(16),
              children: [
                DropdownButtonFormField<int>(
                  initialValue: _bus,
                  decoration: const InputDecoration(labelText: 'Bus', border: OutlineInputBorder()),
                  items: [for (final NamedItem b in o.buses) DropdownMenuItem(value: b.id, child: Text(b.label))],
                  onChanged: (v) => setState(() => _bus = v),
                ),
                const SizedBox(height: 12),
                DropdownButtonFormField<int>(
                  initialValue: _route,
                  decoration: const InputDecoration(labelText: 'Route', border: OutlineInputBorder()),
                  items: [for (final NamedItem r in o.routes) DropdownMenuItem(value: r.id, child: Text(r.label))],
                  onChanged: (v) => setState(() => _route = v),
                ),
                const SizedBox(height: 12),
                DropdownButtonFormField<String>(
                  initialValue: _direction,
                  decoration: const InputDecoration(labelText: 'Direction', border: OutlineInputBorder()),
                  items: const [
                    DropdownMenuItem(value: 'outbound', child: Text('Outbound (first stop to last)')),
                    DropdownMenuItem(value: 'inbound', child: Text('Inbound (last stop to first)')),
                  ],
                  onChanged: (v) => setState(() => _direction = v ?? 'outbound'),
                ),
                const SizedBox(height: 20),
                FilledButton(onPressed: _busy || _bus == null || _route == null ? null : _start, child: Text(_busy ? 'Starting...' : 'Start trip')),
              ],
            ),
    );
  }
}
