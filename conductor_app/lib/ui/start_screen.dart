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
  int? _driver;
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
      await widget.store.startTrip(busId: _bus!, routeId: _route!, direction: _direction, driverId: _driver);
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
                  onChanged: (v) => setState(() {
                    _bus = v;
                    // Pre-select the bus's usual driver; the conductor can change it.
                    _driver = o.buses.where((b) => b.id == v).map((b) => b.defaultDriverId).firstOrNull;
                    // And the route the bus is assigned to: conductors can only start that one.
                    _route = o.buses.where((b) => b.id == v).map((b) => b.defaultRouteId).firstOrNull ?? _route;
                  }),
                ),
                const SizedBox(height: 12),
                DropdownButtonFormField<int?>(
                  key: ValueKey('driver-$_bus'),
                  initialValue: _driver,
                  decoration: const InputDecoration(labelText: 'Driver', border: OutlineInputBorder()),
                  items: [
                    const DropdownMenuItem<int?>(value: null, child: Text('(no driver)')),
                    // The bus's own drivers are labelled so the standby driver is easy to pick when the main one is away.
                    for (final NamedItem d in o.drivers)
                      DropdownMenuItem<int?>(
                        value: d.id,
                        child: Text(() {
                          final bus = o.buses.where((b) => b.id == _bus).firstOrNull;
                          if (bus?.defaultDriverId == d.id) return '${d.label} (main driver)';
                          if (bus?.standbyDriverId == d.id) return '${d.label} (standby driver)';
                          return d.label;
                        }()),
                      ),
                  ],
                  onChanged: (v) => setState(() => _driver = v),
                ),
                const SizedBox(height: 12),
                DropdownButtonFormField<int>(
                  key: ValueKey('route-$_bus'),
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
