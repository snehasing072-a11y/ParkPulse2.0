import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';

const PORT = 3461;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'parkpulse-node-p11-'));
const DB_PATH = path.join(TMP_DIR, 'node_p11.db');

function futureWindow(hoursAhead = 5, durationHours = 2) {
  const start = new Date(Date.now() + hoursAhead * 3600_000);
  start.setMinutes(0, 0, 0);
  const end = new Date(start.getTime() + durationHours * 3600_000);
  const fmt = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${String(
      d.getHours(),
    ).padStart(2, '0')}:00:00`;
  return [fmt(start), fmt(end)];
}

async function waitForHealth(proc) {
  for (let i = 0; i < 40; i++) {
    if (proc.exitCode !== null) {
      throw new Error(`Node fallback server exited prematurely with code ${proc.exitCode}`);
    }
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Timed out waiting for Node fallback server');
}

test('Node fallback Phase 11 BookMyShow-style parking slot selection parity', async () => {
  const proc = spawn('node', ['scripts/cloudrun_server.mjs'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      PARK_DB_PATH: DB_PATH,
      PARK_AUTH_SECRET: 'node-p11-auth-secret',
      ENVIRONMENT: 'development',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth(proc);

    // Register owner & two drivers
    const rOwner = await fetch(`${BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Node P11 Owner',
        email: 'np11_owner@example.com',
        password: 'Password123!',
        role: 'owner',
      }),
    });
    assert.equal(rOwner.status, 201);
    const ownerHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${(await rOwner.json()).access_token}`,
    };

    const rDrv1 = await fetch(`${BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Node P11 Driver1',
        email: 'np11_drv1@example.com',
        password: 'Password123!',
        role: 'driver',
      }),
    });
    assert.equal(rDrv1.status, 201);
    const drv1Headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${(await rDrv1.json()).access_token}`,
    };

    const rDrv2 = await fetch(`${BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Node P11 Driver2',
        email: 'np11_drv2@example.com',
        password: 'Password123!',
        role: 'driver',
      }),
    });
    assert.equal(rDrv2.status, 201);
    const drv2Headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${(await rDrv2.json()).access_token}`,
    };

    // Create facility
    const rFac = await fetch(`${BASE_URL}/api/owner/facilities`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        name: 'Node Visual Slot Hub',
        address: 'Sector 15, Noida',
        area: 'Sector 15',
        lot_type: 'office',
        latitude: 28.584,
        longitude: 77.311,
        capacity: 5,
        bookable_capacity: 5,
        price_per_hour: 50,
        supported_vehicles: 'both',
        opening_time: '00:00',
        closing_time: '24:00',
        is_24_hours: true,
        is_active: true,
      }),
    });
    assert.equal(rFac.status, 201);
    const lotId = (await rFac.json()).id;

    // Without numbered spaces -> has_numbered_spaces=false and no fake slots
    const [st, en] = futureWindow(5, 2);
    const emptyMap = await (
      await fetch(`${BASE_URL}/api/lots/${lotId}/spaces?start_time=${st}&end_time=${en}&vehicle_type=car`)
    ).json();
    assert.equal(emptyMap.has_numbered_spaces, false);
    assert.equal(emptyMap.spaces.length, 0);

    // Bulk create 3 car bays P-01..P-03 with price override 80
    const bulkRes = await fetch(`${BASE_URL}/api/owner/facilities/${lotId}/spaces/bulk`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        prefix: 'P-',
        start_number: 1,
        count: 3,
        pad_width: 2,
        row_label: 'Row P',
        vehicle_type: 'car',
        price_per_hour_override: 80,
      }),
    });
    assert.equal(bulkRes.status, 201);
    const bulkJson = await bulkRes.json();
    assert.equal(bulkJson.has_numbered_spaces, true);
    assert.equal(bulkJson.total_spaces, 3);
    const p01 = bulkJson.spaces.find((s) => s.space_code === 'P-01');
    const p02 = bulkJson.spaces.find((s) => s.space_code === 'P-02');
    assert.ok(p01 && p02);
    assert.equal(p01.effective_price_per_hour, 80);

    // Driver 1 holds P-01 -> locked
    const holdRes = await fetch(`${BASE_URL}/api/bookings/hold`, {
      method: 'POST',
      headers: drv1Headers,
      body: JSON.stringify({
        lot_id: lotId,
        space_id: p01.id,
        start_time: st,
        end_time: en,
        vehicle_type: 'car',
        spaces_reserved: 1,
      }),
    });
    assert.equal(holdRes.status, 201);
    const bk = await holdRes.json();
    assert.equal(bk.space_id, p01.id);
    assert.equal(bk.space_code, 'P-01');
    assert.equal(bk.base_parking_amount_inr, 160);

    const mapLocked = await (
      await fetch(`${BASE_URL}/api/lots/${lotId}/spaces?start_time=${st}&end_time=${en}&vehicle_type=car`)
    ).json();
    assert.equal(mapLocked.spaces.find((s) => s.id === p01.id).slot_state, 'locked');

    // Driver 2 double hold on P-01 -> 409
    const holdDup = await fetch(`${BASE_URL}/api/bookings/hold`, {
      method: 'POST',
      headers: drv2Headers,
      body: JSON.stringify({
        lot_id: lotId,
        space_id: p01.id,
        start_time: st,
        end_time: en,
        vehicle_type: 'car',
        spaces_reserved: 1,
      }),
    });
    assert.equal(holdDup.status, 409);

    // Pay -> booked
    const payRes = await fetch(`${BASE_URL}/api/bookings/${bk.id}/pay`, {
      method: 'POST',
      headers: drv1Headers,
      body: JSON.stringify({ payment_method: 'test_upi', simulate_outcome: 'success' }),
    });
    assert.equal(payRes.status, 200);
    const mapBooked = await (
      await fetch(`${BASE_URL}/api/lots/${lotId}/spaces?start_time=${st}&end_time=${en}&vehicle_type=car`)
    ).json();
    assert.equal(mapBooked.spaces.find((s) => s.id === p01.id).slot_state, 'booked');

    // Cancel -> available again
    const canRes = await fetch(`${BASE_URL}/api/bookings/${bk.id}/cancel`, {
      method: 'POST',
      headers: drv1Headers,
      body: JSON.stringify({ reason: 'Changed plan' }),
    });
    assert.equal(canRes.status, 200);
    const mapFree = await (
      await fetch(`${BASE_URL}/api/lots/${lotId}/spaces?start_time=${st}&end_time=${en}&vehicle_type=car`)
    ).json();
    assert.equal(mapFree.spaces.find((s) => s.id === p01.id).slot_state, 'available');

    // Owner marks P-02 maintenance -> unavailable + 422 on hold
    const maintRes = await fetch(`${BASE_URL}/api/owner/spaces/${p02.id}/status`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({ availability_status: 'maintenance' }),
    });
    assert.equal(maintRes.status, 200);
    const holdMaint = await fetch(`${BASE_URL}/api/bookings/hold`, {
      method: 'POST',
      headers: drv2Headers,
      body: JSON.stringify({
        lot_id: lotId,
        space_id: p02.id,
        start_time: st,
        end_time: en,
        vehicle_type: 'car',
        spaces_reserved: 1,
      }),
    });
    assert.equal(holdMaint.status, 422);
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  }
});
