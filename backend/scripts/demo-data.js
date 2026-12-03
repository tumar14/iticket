// Usage: node scripts/demo-data.js <credentials-file>
// Creates one small TEST company in an empty database: an owner, a conductor, a driver and a standby driver, four stops, a route, fares and a bus.
// The passwords are generated here and written to <credentials-file> (created new, mode 600). They are never printed.
// The fares are made up for testing and are not the approved tariff. Refuses to run in production.
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { pool, withTransaction } from '../src/db.js';
import { hashPassword } from '../src/auth.js';
import * as admin from '../src/admin.js';
import * as buses from '../src/buses.js';

const COMPANY = 'Demo Bus Company (test data)';
const file = process.argv[2];
if (!file) {
  console.error('Usage: node scripts/demo-data.js <credentials-file>');
  process.exit(2);
}
if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to create test data when NODE_ENV=production');
  process.exit(2);
}

const password = () => randomBytes(12).toString('base64url');
const owner = { email: 'owner@demo.test', password: password() };
const conductor = { email: 'conductor@demo.test', password: password() };

// Approximate positions, enough for the map and destination alerts. Distances are in metres from the first stop.
const STOPS = [
  { name: 'Mbabane', latitude: -26.3167, longitude: 31.1333, m: 0 },
  { name: 'Ezulwini', latitude: -26.4000, longitude: 31.2000, m: 14000 },
  { name: 'Matsapha', latitude: -26.5167, longitude: 31.3000, m: 32000 },
  { name: 'Manzini', latitude: -26.4833, longitude: 31.3667, m: 40000 },
];
const FARE_CENTS = [[0, 1, 800], [0, 2, 1500], [0, 3, 1800], [1, 2, 800], [1, 3, 1200], [2, 3, 600]];

try {
  const exists = await pool.query('SELECT 1 FROM companies WHERE name = $1', [COMPANY]);
  if (exists.rowCount) {
    console.error('The test company already exists in this database; nothing was created');
    process.exitCode = 1;
  } else {
    // Written before anything is created, so the passwords can never be lost. An existing file is never overwritten.
    await writeFile(file, `Owner (sign in at /owner):  ${owner.email}  ${owner.password}\nConductor (sign in at /conductor):  ${conductor.email}  ${conductor.password}\n`, { flag: 'wx', mode: 0o600 }).catch((err) => {
      if (err.code === 'EEXIST') { console.error(`${file} already exists; choose a new file name`); process.exit(2); }
      throw err;
    });

    const companyId = await withTransaction(async (db) => {
      const c = await db.query('INSERT INTO companies (name) VALUES ($1) RETURNING id', [COMPANY]);
      for (const [role, name, who] of [['owner', 'Demo Owner', owner], ['conductor', 'Demo Conductor', conductor]]) {
        await db.query(`INSERT INTO users (company_id, role, full_name, email, password_hash) VALUES ($1,$2,$3,$4,$5)`,
          [c.rows[0].id, role, name, who.email, await hashPassword(who.password)]);
      }
      await db.query(`INSERT INTO users (company_id, role, full_name, phone) VALUES ($1,'driver','Demo Driver','+26870000000'), ($1,'driver','Demo Standby Driver','+26870000001')`, [c.rows[0].id]);
      return c.rows[0].id;
    });

    const stops = [];
    for (const s of STOPS) stops.push(await admin.createStop(companyId, { name: s.name, latitude: s.latitude, longitude: s.longitude }));
    const route = await admin.createRoute(companyId, { name: 'Mbabane - Manzini', stops: stops.map((s, i) => ({ stopId: s.id, distanceFromStartM: STOPS[i].m })) });
    for (const [a, b, cents] of FARE_CENTS) await admin.setFare(companyId, route.id, { stopAId: stops[a].id, stopBId: stops[b].id, amountCents: cents });

    const crew = (await pool.query(`SELECT id, role, full_name FROM users WHERE company_id = $1 AND role IN ('driver','conductor')`, [companyId])).rows;
    await buses.createBus(companyId, {
      registration: 'DEMO 001', make: 'Toyota', model: 'Quantum', yearOfManufacture: 2020, seatCount: 15, layout: '2+2', standingCapacity: 0,
      driverId: crew.find((u) => u.full_name === 'Demo Driver').id, standbyDriverId: crew.find((u) => u.full_name === 'Demo Standby Driver').id,
      conductorIds: [crew.find((u) => u.role === 'conductor').id],
    });
    console.log(`Created "${COMPANY}": owner ${owner.email}, conductor ${conductor.email}, 1 route with 6 test fares, bus DEMO 001.`);
    console.log(`Passwords are in ${file}`);
  }
} finally {
  await pool.end();
}
