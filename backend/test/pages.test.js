import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';

let server, base;
before(async () => {
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('pages are served with a strict CSP and no inline script or style', async () => {
  for (const path of ['/s/any-token', '/b/any-token', '/lost/any-token', '/conductor', '/owner']) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type'), /text\/html/);
    assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const html = await res.text();
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), `${path} has an inline script`);
    assert.ok(!/\sstyle=|<style/i.test(html), `${path} has inline style`);
  }
});

test('the conductor app shares the server fare engine and ships an offline worker', async () => {
  const fare = await fetch(`${base}/shared/fare.js`);
  assert.equal(fare.status, 200);
  assert.match(fare.headers.get('content-type'), /javascript/);
  assert.match(await fare.text(), /export function quoteFare/);
  for (const path of ['/sw.js', '/manifest.webmanifest', '/conductor.js', '/passenger.js', '/owner.js', '/setup.js', '/seateditor.js', '/register.js', '/charts.js', '/logo.svg', '/map.js', '/inbox.js', '/bus.js', '/lost.js', '/ticketqr.js', '/vendor/qrcode.js', '/app.css']) {
    assert.equal((await fetch(base + path)).status, 200, path);
  }
});

test('source files and unknown paths are not served', async () => {
  assert.equal((await fetch(`${base}/src/auth.js`)).status, 404);
  assert.equal((await fetch(`${base}/package.json`)).status, 404);
  assert.equal((await fetch(`${base}/..%2fsrc%2fauth.js`)).status, 404);
});

test('map tile setting: https with {z}/{x}/{y} only, and the CSP allows exactly that origin', async () => {
  const { parseTileUrl } = await import('../src/app.js');
  assert.deepEqual(parseTileUrl(undefined), { url: null, origin: null });
  assert.equal(parseTileUrl('https://tiles.example.test/{z}/{x}/{y}.png').origin, 'https://tiles.example.test');
  for (const bad of ['http://tiles.example.test/{z}/{x}/{y}.png', 'https://tiles.example.test/tiles.png', 'not a url', 'https://t.test/{z}/{x}/']) {
    assert.throws(() => parseTileUrl(bad), /MAP_TILE_URL/, bad);
  }

  process.env.MAP_TILE_URL = 'https://tiles.example.test/{z}/{x}/{y}.png';
  const tiled = createApp().listen(0);
  try {
    await new Promise((r) => tiled.once('listening', r));
    const res = await fetch(`http://127.0.0.1:${tiled.address().port}/owner`);
    assert.match(res.headers.get('content-security-policy'), /img-src 'self' data: https:\/\/tiles\.example\.test;/);
  } finally {
    delete process.env.MAP_TILE_URL;
    tiled.close();
  }
  const plain = await fetch(`${base}/owner`);
  assert.match(plain.headers.get('content-security-policy'), /img-src 'self' data:;/);
});
