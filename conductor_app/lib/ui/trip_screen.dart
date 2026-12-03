import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../fare.dart';
import '../models.dart';
import '../store.dart';
import 'app.dart';
import 'check_ticket_screen.dart';
import 'payments_screen.dart';
import 'report_screen.dart';

class TripScreen extends StatelessWidget {
  const TripScreen({super.key, required this.store});
  final ConductorStore store;

  @override
  Widget build(BuildContext context) {
    final trip = store.trip!;
    final pack = trip.pack;
    final live = trip.tickets.where((t) => t.status != 'cancelled').toList();
    final onBoard = live.where((t) => t.onBoard).toList();
    final seatBy = {for (final t in onBoard.where((t) => t.seatId != null)) t.seatId!: t};
    final expected = live.fold<int>(0, (n, t) => n + t.fareCents);
    final collected = live.fold<int>(0, (n, t) => n + (t.paidCents < t.fareCents ? t.paidCents : t.fareCents));
    final freeSeats = pack.seats.where((s) => !s.blocked).length - seatBy.length;

    return Scaffold(
      appBar: AppBar(
        title: Text('Bus ${pack.registration}'),
        actions: [
          Padding(padding: const EdgeInsets.only(right: 4), child: Center(child: _NetChip(store: store))),
          IconButton(
            tooltip: 'Report an incident or found item',
            icon: const Icon(Icons.report_problem_outlined),
            onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ReportScreen(store: store))),
          ),
          IconButton(
            tooltip: 'Payments',
            icon: const Icon(Icons.receipt_long_outlined),
            onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => PaymentsScreen(store: store))),
          ),
          IconButton(
            tooltip: 'Check ticket',
            icon: const Icon(Icons.fact_check_outlined),
            onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => CheckTicketScreen(store: store))),
          ),
          IconButton(tooltip: 'Sync now', icon: store.syncing ? const SizedBox.square(dimension: 20, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.sync), onPressed: store.syncing ? null : () => _syncNow(context)),
          PopupMenuButton<String>(
            onSelected: (v) => v == 'out' ? _signOut(context) : null,
            itemBuilder: (_) => const [PopupMenuItem(value: 'out', child: Text('Sign out'))],
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(12),
        children: [
          Card(
            child: Padding(
              padding: const EdgeInsets.all(12),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text('${seatBy.length} seats taken, $freeSeats free. ${live.length} passengers, ${live.where((t) => t.dueCents == 0).length} paid.'),
                const SizedBox(height: 6),
                Text('Expected ${money(expected)}  |  Collected ${money(collected)}', style: Theme.of(context).textTheme.bodyMedium),
                Text('Owing ${money(expected - collected)}', style: Theme.of(context).textTheme.titleMedium),
              ]),
            ),
          ),
          for (var i = 0; i < trip.rejected.length; i++)
            Card(
              color: Theme.of(context).colorScheme.errorContainer,
              child: ListTile(
                title: Text('Not saved: ${trip.rejected[i]}'),
                trailing: TextButton(onPressed: () => store.dismissRejection(i), child: const Text('Dismiss')),
              ),
            ),
          for (final a in store.alerts) _AlertCard(alert: a, store: store),
          const SizedBox(height: 8),
          Text('Seats', style: Theme.of(context).textTheme.titleMedium),
          const SizedBox(height: 8),
          _SeatMap(pack: pack, seatBy: seatBy, onTap: (s) => _addPassenger(context, seat: s)),
          const SizedBox(height: 8),
          OutlinedButton.icon(onPressed: () => _addPassenger(context), icon: const Icon(Icons.person_add_alt), label: const Text('Add standing passenger')),
          const SizedBox(height: 16),
          Text('Passengers', style: Theme.of(context).textTheme.titleMedium),
          if (onBoard.isEmpty) const Padding(padding: EdgeInsets.all(12), child: Text('Nobody on board yet.')),
          for (final t in onBoard) _TicketCard(ticket: t, store: store),
          const SizedBox(height: 16),
          FilledButton.tonal(
            style: FilledButton.styleFrom(backgroundColor: Theme.of(context).colorScheme.error, foregroundColor: Theme.of(context).colorScheme.onError),
            onPressed: () => _closeTrip(context),
            child: const Text('Close trip'),
          ),
          const SizedBox(height: 24),
        ],
      ),
    );
  }

  Future<void> _syncNow(BuildContext context) async {
    await store.sync();
    if (!context.mounted) return;
    showNotice(context, store.pending == 0 ? 'Everything is saved' : 'Could not sync yet. Your work is saved on this phone.');
  }

  Future<void> _signOut(BuildContext context) async {
    if (store.pending > 0) {
      final ok = await showDialog<bool>(
        context: context,
        builder: (c) => AlertDialog(
          title: const Text('Sign out?'),
          content: const Text('You have entries not synced. They stay on this phone and sync when you sign in again.'),
          actions: [TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Stay')), TextButton(onPressed: () => Navigator.pop(c, true), child: const Text('Sign out'))],
        ),
      );
      if (ok != true) return;
    }
    await store.logout();
  }

  Future<void> _closeTrip(BuildContext context) async {
    final owing = store.trip!.tickets.where((t) => t.onBoard && t.dueCents > 0).length;
    if (owing > 0) {
      final ok = await showDialog<bool>(
        context: context,
        builder: (c) => AlertDialog(
          title: const Text('Close trip?'),
          content: Text('$owing passenger(s) still owe fares.'),
          actions: [TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Back')), TextButton(onPressed: () => Navigator.pop(c, true), child: const Text('Close anyway'))],
        ),
      );
      if (ok != true) return;
    }
    try {
      await store.completeTrip();
      if (context.mounted) showNotice(context, 'Trip closed');
    } on ActionException catch (e) {
      if (context.mounted) showError(context, e);
    }
  }

  void _addPassenger(BuildContext context, {Seat? seat}) {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (_) => AddPassengerSheet(store: store, seat: seat),
    );
  }
}

class _NetChip extends StatelessWidget {
  const _NetChip({required this.store});
  final ConductorStore store;

  @override
  Widget build(BuildContext context) {
    final p = store.pending;
    final text = !store.online ? (p > 0 ? 'Offline, $p to sync' : 'Offline') : (p > 0 ? '$p to sync' : 'Synced');
    final warn = !store.online || p > 0;
    final scheme = Theme.of(context).colorScheme;
    return Chip(
      visualDensity: VisualDensity.compact,
      label: Text(text, style: const TextStyle(fontSize: 12)),
      backgroundColor: warn ? scheme.tertiaryContainer : scheme.primaryContainer,
    );
  }
}

/// Draws the bus from its blueprint (rows and columns, aisle included). Buses without a layout fall back to a wrapped list.
class _SeatMap extends StatelessWidget {
  const _SeatMap({required this.pack, required this.seatBy, required this.onTap});
  final TripPack pack;
  final Map<int, Ticket> seatBy;
  final void Function(Seat) onTap;

  @override
  Widget build(BuildContext context) {
    final laidOut = pack.seats.isNotEmpty && pack.seats.every((s) => s.row != null && s.col != null);
    if (!laidOut) {
      return Wrap(spacing: 8, runSpacing: 8, children: [
        for (final s in pack.seats) _SeatButton(seat: s, ticket: seatBy[s.id], pack: pack, onTap: () => onTap(s)),
      ]);
    }
    final cols = pack.layoutColumns;
    final rows = pack.seats.map((s) => s.row!).reduce((a, b) => a > b ? a : b);
    final bySlot = {for (final s in pack.seats) (s.row!, s.col!): s};
    return LayoutBuilder(builder: (context, box) {
      final cell = ((box.maxWidth - (cols - 1) * 8) / cols).clamp(40.0, 76.0);
      return Column(children: [
        for (var r = 1; r <= rows; r++)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
              for (var c = 1; c <= cols; c++)
                Padding(
                  padding: EdgeInsets.only(right: c < cols ? 8 : 0),
                  child: SizedBox(
                    width: cell,
                    height: 64,
                    child: bySlot[(r, c)] == null
                        ? null
                        : _SeatButton(seat: bySlot[(r, c)]!, ticket: seatBy[bySlot[(r, c)]!.id], pack: pack, width: cell, onTap: () => onTap(bySlot[(r, c)]!)),
                  ),
                ),
            ]),
          ),
      ]);
    });
  }
}

class _SeatButton extends StatelessWidget {
  const _SeatButton({required this.seat, required this.ticket, required this.pack, required this.onTap, this.width = 76});
  final double width;
  final Seat seat;
  final Ticket? ticket;
  final TripPack pack;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final t = ticket;
    final bg = seat.blocked ? scheme.surfaceContainerHighest : t == null ? scheme.surface : (t.dueCents == 0 ? scheme.primaryContainer : scheme.tertiaryContainer);
    return SizedBox(
      width: width,
      height: 64,
      child: Material(
        color: bg,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10), side: BorderSide(color: scheme.outlineVariant, width: 1.5)),
        child: InkWell(
          borderRadius: BorderRadius.circular(10),
          onTap: seat.blocked ? null : onTap,
          child: Padding(
            padding: const EdgeInsets.all(4),
            child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
              Text('${seat.seatNumber}', style: const TextStyle(fontWeight: FontWeight.bold)),
              if (t != null) Text(pack.stopName(t.alightStopId), maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 11)),
            ]),
          ),
        ),
      ),
    );
  }
}

class _AlertCard extends StatelessWidget {
  const _AlertCard({required this.alert, required this.store});
  final TripAlert alert;
  final ConductorStore store;

  @override
  Widget build(BuildContext context) {
    return Card(
      color: Theme.of(context).colorScheme.tertiaryContainer,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text('Approaching ${alert.stopName} (${(alert.distanceM / 1000).toStringAsFixed(1)} km)', style: Theme.of(context).textTheme.titleSmall),
          for (final p in alert.passengers)
            Builder(builder: (context) {
              Ticket? t;
              for (final x in store.trip!.tickets) {
                if (x.id == p.ticketId) t = x;
              }
              return Row(children: [
                Expanded(child: Text('${p.seatNumber != null ? 'Seat ${p.seatNumber}' : 'Standing'}${p.name != null ? ' ${p.name}' : ''}')),
                if (t != null && t.onBoard) TextButton(onPressed: () => store.markAlighted(t!), child: const Text('Got off')) else const Text('Done'),
              ]);
            }),
        ]),
      ),
    );
  }
}

class _TicketCard extends StatelessWidget {
  const _TicketCard({required this.ticket, required this.store});
  final Ticket ticket;
  final ConductorStore store;

  @override
  Widget build(BuildContext context) {
    final t = ticket;
    final pack = store.trip!.pack;
    final due = t.dueCents;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text('${t.seatNumber != null ? 'Seat ${t.seatNumber}' : 'Standing'}${t.name != null ? '  ${t.name}' : ''}', style: Theme.of(context).textTheme.titleSmall),
          Text('${pack.stopName(t.boardStopId)} to ${pack.stopName(t.alightStopId)}  |  ${t.ticketNo ?? 'not synced'}', style: Theme.of(context).textTheme.bodySmall),
          const SizedBox(height: 4),
          Text(due > 0 ? '${money(t.fareCents)}  |  Owing ${money(due)}' : '${money(t.fareCents)}  |  Paid'),
          const SizedBox(height: 8),
          Wrap(spacing: 8, children: [
            if (due > 0) FilledButton(onPressed: () => _collect(context), child: const Text('Collect')),
            OutlinedButton(onPressed: () => store.markAlighted(t), child: const Text('Got off')),
            if (t.paidCents == 0) OutlinedButton(onPressed: () => store.cancelTicket(t), child: const Text('Cancel')),
          ]),
        ]),
      ),
    );
  }

  Future<void> _collect(BuildContext context) async {
    final cents = await showDialog<int>(context: context, builder: (_) => CollectDialog(due: ticket.dueCents));
    if (cents == null || !context.mounted) return;
    try {
      final c = store.collectCash(ticket, cents);
      showNotice(context, c.changeCents > 0 ? 'Give change: ${money(c.changeCents)}' : 'Paid, no change due');
    } on ActionException catch (e) {
      showError(context, e);
    }
  }
}

class CollectDialog extends StatefulWidget {
  const CollectDialog({super.key, required this.due});
  final int due;

  @override
  State<CollectDialog> createState() => _CollectDialogState();
}

class _CollectDialogState extends State<CollectDialog> {
  late final TextEditingController _c = TextEditingController(text: (widget.due / 100).toStringAsFixed(2));

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  int? get _cents {
    final v = double.tryParse(_c.text.replaceAll(',', '.'));
    return v == null ? null : (v * 100).round();
  }

  @override
  Widget build(BuildContext context) {
    final cents = _cents;
    final ok = cents != null && cents >= widget.due;
    return AlertDialog(
      title: Text('Collect ${money(widget.due)}'),
      content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
        TextField(
          controller: _c,
          autofocus: true,
          keyboardType: const TextInputType.numberWithOptions(decimal: true),
          inputFormatters: [FilteringTextInputFormatter.allow(RegExp(r'[0-9.,]'))],
          decoration: const InputDecoration(labelText: 'Cash received (E)', border: OutlineInputBorder()),
          onChanged: (_) => setState(() {}),
        ),
        const SizedBox(height: 12),
        Text(ok ? 'Change ${money(cents - widget.due)}' : 'Amount is less than the fare', style: Theme.of(context).textTheme.titleMedium),
      ]),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('Back')),
        FilledButton(onPressed: ok ? () => Navigator.pop(context, cents) : null, child: const Text('Record payment')),
      ],
    );
  }
}

class AddPassengerSheet extends StatefulWidget {
  const AddPassengerSheet({super.key, required this.store, this.seat});
  final ConductorStore store;
  final Seat? seat;

  @override
  State<AddPassengerSheet> createState() => _AddPassengerSheetState();
}

class _AddPassengerSheetState extends State<AddPassengerSheet> {
  int? _board;
  int? _alight;
  final _name = TextEditingController();

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  String? get _preview {
    if (_board == null || _alight == null) return null;
    final p = widget.store.trip!.pack;
    try {
      return money(quoteFare(stops: p.stops, direction: p.direction, fareRules: p.fareRules, boardStopId: _board!, alightStopId: _alight!, at: DateTime.now()).amountCents);
    } on FareException catch (e) {
      return e.message;
    }
  }

  void _issue() {
    try {
      final t = widget.store.addTicket(
        seatId: widget.seat?.id,
        seatNumber: widget.seat?.seatNumber,
        boardStopId: _board!,
        alightStopId: _alight!,
        name: _name.text,
      );
      Navigator.pop(context);
      showNotice(context, 'Ticket issued: ${money(t.fareCents)}');
    } on ActionException catch (e) {
      showError(context, e);
    }
  }

  @override
  Widget build(BuildContext context) {
    final stops = widget.store.trip!.pack.stops;
    final preview = _preview;
    final canIssue = preview != null && preview.startsWith('E');
    return Padding(
      padding: EdgeInsets.fromLTRB(16, 16, 16, 16 + MediaQuery.of(context).viewInsets.bottom),
      child: SingleChildScrollView(
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text(widget.seat != null ? 'Seat ${widget.seat!.seatNumber}' : 'Standing passenger', style: Theme.of(context).textTheme.titleLarge),
          const SizedBox(height: 12),
          DropdownButtonFormField<int>(
            initialValue: _board,
            decoration: const InputDecoration(labelText: 'Boarding at', border: OutlineInputBorder()),
            items: [for (final s in stops) DropdownMenuItem(value: s.stopId, child: Text(s.name))],
            onChanged: (v) => setState(() => _board = v),
          ),
          const SizedBox(height: 12),
          DropdownButtonFormField<int>(
            initialValue: _alight,
            decoration: const InputDecoration(labelText: 'Going to', border: OutlineInputBorder()),
            items: [for (final s in stops) DropdownMenuItem(value: s.stopId, child: Text(s.name))],
            onChanged: (v) => setState(() => _alight = v),
          ),
          const SizedBox(height: 12),
          TextField(controller: _name, maxLength: 100, decoration: const InputDecoration(labelText: 'Name (optional)', border: OutlineInputBorder())),
          if (preview != null) Text(preview, style: Theme.of(context).textTheme.headlineSmall?.copyWith(color: canIssue ? null : Theme.of(context).colorScheme.error)),
          const SizedBox(height: 12),
          FilledButton(onPressed: canIssue ? _issue : null, child: const Text('Issue ticket')),
        ]),
      ),
    );
  }
}
