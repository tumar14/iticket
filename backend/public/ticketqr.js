// Draws the ticket's QR code (it only carries the ticket number; the conductor's app looks the number up on the server).
window.TicketQr = {
  draw(ticketNo) {
    const qr = qrcode(0, 'M');
    qr.addData(ticketNo);
    qr.make();
    const svg = new DOMParser().parseFromString(qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true }), 'image/svg+xml').documentElement;
    const wrap = document.createElement('div');
    wrap.className = 'ticket-qr';
    wrap.setAttribute('role', 'img');
    wrap.setAttribute('aria-label', `QR code for ticket ${ticketNo}`);
    wrap.append(document.importNode(svg, true));
    return wrap;
  },
};
