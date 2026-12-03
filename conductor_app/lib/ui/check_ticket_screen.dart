import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../fare.dart';
import '../models.dart';
import '../store.dart';
import 'scan_screen.dart';

const _reasons = {
  'CANCELLED': 'This ticket was cancelled',
  'TRIP_ENDED': 'The trip for this ticket has ended',
  'ALREADY_ALIGHTED': 'This passenger already got off',
};

class CheckTicketScreen extends StatefulWidget {
  const CheckTicketScreen({super.key, required this.store, this.scan = scanTicket});
  final ConductorStore store;

  /// Reads a ticket number from the camera. Replaceable so tests can supply a number without a camera.
  final Future<String?> Function(BuildContext) scan;

  @override
  State<CheckTicketScreen> createState() => _CheckTicketScreenState();
}

class _CheckTicketScreenState extends State<CheckTicketScreen> {
  final _digits = TextEditingController();
  TicketCheck? _result;
  String? _error;
  bool _busy = false;

  @override
  void dispose() {
    _digits.dispose();
    super.dispose();
  }

  Future<void> _scan() async {
    final code = await widget.scan(context);
    if (code == null || !mounted) return;
    setState(() => _digits.text = code.substring(2));
    await _check();
  }

  Future<void> _check() async {
    setState(() {
      _busy = true;
      _error = null;
      _result = null;
    });
    try {
      final r = await widget.store.checkTicket('TK${_digits.text}');
      if (mounted) setState(() => _result = r);
    } on ActionException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final r = _result;
    return Scaffold(
      appBar: AppBar(title: const Text('Check ticket')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          TextField(
            controller: _digits,
            autofocus: true,
            maxLength: 8,
            keyboardType: TextInputType.number,
            inputFormatters: [FilteringTextInputFormatter.digitsOnly],
            decoration: const InputDecoration(labelText: 'Ticket number', prefixText: 'TK', border: OutlineInputBorder(), helperText: 'The 8 digits after TK'),
            onChanged: (_) => setState(() {}),
            onSubmitted: (_) => _digits.text.length == 8 && !_busy ? _check() : null,
          ),
          const SizedBox(height: 8),
          FilledButton(onPressed: _digits.text.length == 8 && !_busy ? _check : null, child: Text(_busy ? 'Checking...' : 'Check')),
          const SizedBox(height: 8),
          OutlinedButton.icon(onPressed: _busy ? null : _scan, icon: const Icon(Icons.qr_code_scanner), label: const Text('Scan QR code')),
          if (_error != null)
            Card(color: scheme.errorContainer, margin: const EdgeInsets.only(top: 16), child: Padding(padding: const EdgeInsets.all(16), child: Text(_error!))),
          if (r != null) _ResultCard(result: r),
        ],
      ),
    );
  }
}

class _ResultCard extends StatelessWidget {
  const _ResultCard({required this.result});
  final TicketCheck result;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final r = result;
    return Card(
      color: r.valid ? scheme.primaryContainer : scheme.errorContainer,
      margin: const EdgeInsets.only(top: 16),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(r.valid ? 'Valid ticket' : (_reasons[r.reason] ?? 'Not valid'), style: Theme.of(context).textTheme.titleLarge),
          const SizedBox(height: 8),
          Text('${r.ticketNo}  |  Bus ${r.registration}'),
          Text(r.seatNumber != null ? 'Seat ${r.seatNumber}' : 'Standing'),
          Text('${r.boardStop} to ${r.alightStop}'),
          const SizedBox(height: 8),
          Text(r.paid ? '${money(r.fareCents)}  |  Paid' : '${money(r.fareCents)}  |  Owing ${money(r.dueCents)}', style: Theme.of(context).textTheme.titleMedium),
          if (r.fromPhone) ...[
            const SizedBox(height: 8),
            const Text('No connection: this is the last saved copy on this phone and may be out of date.'),
          ],
        ]),
      ),
    );
  }
}
