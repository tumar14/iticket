import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../store.dart';
import 'app.dart';

const incidentKinds = {
  'breakdown': 'Breakdown',
  'accident': 'Accident',
  'security': 'Security incident',
  'route_disruption': 'Route disruption',
  'passenger_emergency': 'Passenger emergency',
  'other': 'Something else',
};

/// Incident reports and found items. Both are saved on the phone first and sent when there is a connection.
class ReportScreen extends StatefulWidget {
  const ReportScreen({super.key, required this.store});
  final ConductorStore store;

  @override
  State<ReportScreen> createState() => _ReportScreenState();
}

class _ReportScreenState extends State<ReportScreen> {
  bool _incident = true;
  String _kind = 'breakdown';
  bool _includePosition = true;
  final _text = TextEditingController();
  final _seat = TextEditingController();

  @override
  void dispose() {
    _text.dispose();
    _seat.dispose();
    super.dispose();
  }

  void _send() {
    try {
      if (_incident) {
        widget.store.reportIncident(kind: _kind, description: _text.text, includePosition: _includePosition);
      } else {
        widget.store.logFoundItem(description: _text.text, seatNumber: int.tryParse(_seat.text));
      }
    } on ActionException catch (e) {
      showError(context, e);
      return;
    }
    Navigator.of(context).pop();
    showNotice(context, _incident ? 'Incident report saved. It is sent as soon as there is a connection.' : 'Found item saved. It is sent as soon as there is a connection.');
  }

  @override
  Widget build(BuildContext context) {
    final pending = widget.store.pendingReports;
    return Scaffold(
      appBar: AppBar(title: const Text('Report')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          SegmentedButton<bool>(
            segments: const [ButtonSegment(value: true, label: Text('Incident')), ButtonSegment(value: false, label: Text('Found item'))],
            selected: {_incident},
            onSelectionChanged: (s) => setState(() => _incident = s.first),
          ),
          const SizedBox(height: 16),
          if (pending > 0)
            Card(
              color: Theme.of(context).colorScheme.tertiaryContainer,
              child: Padding(padding: const EdgeInsets.all(12), child: Text('$pending report(s) saved on this phone, waiting to be sent.')),
            ),
          if (_incident) ...[
            DropdownButtonFormField<String>(
              initialValue: _kind,
              decoration: const InputDecoration(labelText: 'What happened?', border: OutlineInputBorder()),
              items: [for (final e in incidentKinds.entries) DropdownMenuItem(value: e.key, child: Text(e.value))],
              onChanged: (v) => setState(() => _kind = v ?? 'other'),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _text,
              maxLines: 4,
              maxLength: 1000,
              decoration: const InputDecoration(labelText: 'Details', border: OutlineInputBorder()),
            ),
            CheckboxListTile(
              contentPadding: EdgeInsets.zero,
              value: _includePosition,
              onChanged: (v) => setState(() => _includePosition = v ?? true),
              title: const Text("Include the bus's last known position"),
            ),
          ] else ...[
            TextField(
              controller: _text,
              maxLength: 500,
              decoration: const InputDecoration(labelText: 'What was found?', border: OutlineInputBorder()),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _seat,
              keyboardType: TextInputType.number,
              inputFormatters: [FilteringTextInputFormatter.digitsOnly],
              decoration: const InputDecoration(labelText: 'Seat number (optional)', border: OutlineInputBorder()),
            ),
          ],
          const SizedBox(height: 12),
          FilledButton(onPressed: _send, child: Text(_incident ? 'Send report' : 'Save')),
        ],
      ),
    );
  }
}
