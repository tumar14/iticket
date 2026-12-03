import 'package:flutter/material.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

/// Ticket numbers look like TK00000123. Anything else a camera might see (other QR codes) is ignored.
final ticketNumber = RegExp(r'^TK\d{8}$');

/// Opens the camera and returns the first ticket number it reads, or null if the conductor goes back.
Future<String?> scanTicket(BuildContext context) => Navigator.of(context).push<String>(MaterialPageRoute(builder: (_) => const ScanScreen()));

class ScanScreen extends StatefulWidget {
  const ScanScreen({super.key});

  @override
  State<ScanScreen> createState() => _ScanScreenState();
}

class _ScanScreenState extends State<ScanScreen> {
  final _controller = MobileScannerController(formats: const [BarcodeFormat.qrCode], detectionSpeed: DetectionSpeed.noDuplicates);
  bool _done = false;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _onDetect(BarcodeCapture capture) {
    if (_done) return;
    for (final b in capture.barcodes) {
      final raw = b.rawValue?.trim().toUpperCase();
      if (raw != null && ticketNumber.hasMatch(raw)) {
        _done = true;
        Navigator.of(context).pop(raw);
        return;
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Scan ticket')),
      body: Stack(children: [
        MobileScanner(
          controller: _controller,
          onDetect: _onDetect,
          errorBuilder: (context, error) => Center(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Text('The camera could not be opened. Allow camera access in the phone settings, or go back and type the ticket number.', textAlign: TextAlign.center, style: Theme.of(context).textTheme.titleMedium),
            ),
          ),
        ),
        const Positioned(left: 0, right: 0, bottom: 24, child: Center(child: Text('Point the camera at the QR code on the passenger\'s ticket', style: TextStyle(color: Colors.white, shadows: [Shadow(blurRadius: 4)])))),
      ]),
    );
  }
}
