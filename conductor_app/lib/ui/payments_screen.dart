import 'package:flutter/material.dart';

import '../fare.dart';
import '../store.dart';
import 'app.dart';

const methodLabels = {'cash': 'Cash', 'mobile_money': 'Mobile money', 'card': 'Card', 'wallet': 'Wallet'};

String _time(DateTime t) {
  final l = t.toLocal();
  return '${l.hour.toString().padLeft(2, '0')}:${l.minute.toString().padLeft(2, '0')}';
}

class PaymentsScreen extends StatefulWidget {
  const PaymentsScreen({super.key, required this.store});
  final ConductorStore store;

  @override
  State<PaymentsScreen> createState() => _PaymentsScreenState();
}

class _PaymentsScreenState extends State<PaymentsScreen> {
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _refresh(quiet: true);
  }

  Future<void> _refresh({bool quiet = false}) async {
    setState(() => _busy = true);
    try {
      await widget.store.refreshPayments();
    } on ActionException catch (e) {
      if (!quiet && mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: widget.store,
      builder: (context, _) {
        final h = widget.store.trip?.payments;
        final pending = widget.store.pendingPayments;
        return Scaffold(
          appBar: AppBar(
            title: const Text('Payments'),
            actions: [
              IconButton(
                tooltip: 'Refresh',
                icon: _busy ? const SizedBox.square(dimension: 20, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.refresh),
                onPressed: _busy ? null : _refresh,
              ),
            ],
          ),
          body: ListView(
            padding: const EdgeInsets.all(12),
            children: [
              if (pending > 0)
                Card(
                  color: Theme.of(context).colorScheme.tertiaryContainer,
                  child: Padding(padding: const EdgeInsets.all(12), child: Text('$pending payment(s) recorded on this phone are not synced yet. They appear here once they reach the server.')),
                ),
              if (h == null)
                const Padding(padding: EdgeInsets.all(16), child: Text('No payments saved yet.'))
              else ...[
                Card(
                  child: Padding(
                    padding: const EdgeInsets.all(12),
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Text('${h.rows.length} payments, ${money(h.amountCents)}', style: Theme.of(context).textTheme.titleMedium),
                      for (final e in h.byMethod.entries) Text('${methodLabels[e.key] ?? e.key}: ${money(e.value)}'),
                      if (h.changeGivenCents > 0) Text('Change given: ${money(h.changeGivenCents)}'),
                      if (!widget.store.online) Text('No connection: showing the list as of ${_time(h.at)}.', style: Theme.of(context).textTheme.bodySmall),
                    ]),
                  ),
                ),
                for (final p in h.rows)
                  ListTile(
                    dense: true,
                    title: Text('${p.ticketNo}  |  ${p.seatNumber != null ? 'Seat ${p.seatNumber}' : 'Standing'}'),
                    subtitle: Text('${_time(p.createdAt)}  |  ${methodLabels[p.method] ?? p.method}${p.changeCents > 0 ? '  |  change ${money(p.changeCents)}' : ''}'),
                    trailing: Text(money(p.amountCents), style: Theme.of(context).textTheme.titleSmall),
                  ),
              ],
            ],
          ),
        );
      },
    );
  }
}
