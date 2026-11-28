import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';

const PORT = 3457;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'parkpulse-node-p7-'));
const DB_PATH = path.join(TMP_DIR, 'node_p7.db');
const TEST_SECRET = 'rzp_test_node_secret_123';
const WH_SECRET = 'whsec_node_test_123';

function signWebhook(rawBody, secret) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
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

test('Node fallback Phase 7 Razorpay endpoints & schema parity', async () => {
  const proc = spawn('node', ['scripts/cloudrun_server.mjs'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      PARK_DB_PATH: DB_PATH,
      PARK_AUTH_SECRET: 'node-p7-auth-secret',
      RAZORPAY_KEY_ID: 'rzp_test_node123',
      RAZORPAY_KEY_SECRET: TEST_SECRET,
      RAZORPAY_WEBHOOK_SECRET: WH_SECRET,
      ENVIRONMENT: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth(proc);

    // 1. Config endpoint reflects test mode & production simulated block
    const cfgRes = await fetch(`${BASE_URL}/api/payments/config`);
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.razorpay_enabled, true);
    assert.equal(cfg.razorpay_mode, 'razorpay_test');
    assert.equal(cfg.fallback_simulated_enabled, false);
    assert.equal(cfg.webhook_configured, true);

    // 2. Register driver & create hold
    const regRes = await fetch(`${BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({
        name: 'Node Driver',
        email: 'node_p7@example.com',
        password: 'Password123!',
        role: 'driver',
      }),
    });
    assert.equal(regRes.status, 201);
    const auth = await regRes.json();
    const headers = {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      Authorization: `Bearer ${auth.access_token}`,
    };

    const start = new Date(Date.now() + 4 * 3600 * 1000);
    start.setMinutes(0, 0, 0);
    const end = new Date(start.getTime() + 2 * 3600 * 1000);
    const fmt = (d) => {
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:00`;
    };

    const holdRes = await fetch(`${BASE_URL}/api/bookings/hold`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        lot_id: 1,
        start_time: fmt(start),
        end_time: fmt(end),
        vehicle_type: 'car',
        spaces_reserved: 1,
        redeem_points: 0,
      }),
    });
    assert.equal(holdRes.status, 201);
    const hold = await holdRes.json();

    // 3. Production blocks simulated payment endpoint
    const simRes = await fetch(`${BASE_URL}/api/bookings/${hold.id}/pay`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ payment_method: 'test_upi', simulate_outcome: 'success' }),
    });
    assert.equal(simRes.status, 403);

    // 4. Verify signature mismatch returns 400 and logs failed charge
    const badVerify = await fetch(`${BASE_URL}/api/payments/razorpay/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        booking_id: hold.id,
        razorpay_order_id: 'order_node_001',
        razorpay_payment_id: 'pay_node_bad',
        razorpay_signature: '0'.repeat(64),
      }),
    });
    assert.equal(badVerify.status, 400);

    // 5. Webhook invalid signature -> 400, valid signature -> 200 confirms booking via webhook
    const whPayload = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_node_wh_001',
            order_id: 'order_node_wh_001',
            status: 'captured',
            method: 'upi',
            amount: Math.round(hold.total_amount_inr * 100),
            notes: { booking_id: String(hold.id) },
          },
        },
      },
    });
    const whBad = await fetch(`${BASE_URL}/api/payments/razorpay/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': 'bad_sig',
        'X-Razorpay-Event-Id': 'evt_node_1',
      },
      body: whPayload,
    });
    assert.equal(whBad.status, 400);

    const whSig = signWebhook(whPayload, WH_SECRET);
    const whGood = await fetch(`${BASE_URL}/api/payments/razorpay/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': whSig,
        'X-Razorpay-Event-Id': 'evt_node_1',
      },
      body: whPayload,
    });
    assert.equal(whGood.status, 200);
    const whJson = await whGood.json();
    assert.equal(whJson.status, 'confirmed_via_webhook');

    // Replay deduplication
    const whReplay = await fetch(`${BASE_URL}/api/payments/razorpay/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': whSig,
        'X-Razorpay-Event-Id': 'evt_node_1',
      },
      body: whPayload,
    });
    assert.equal(whReplay.status, 200);
    assert.equal((await whReplay.json()).status, 'already_processed');

    // 6. Payment history reflects 1 failed + 1 succeeded
    const histRes = await fetch(`${BASE_URL}/api/payments/my`, { headers });
    assert.equal(histRes.status, 200);
    const hist = await histRes.json();
    assert.equal(hist.summary.succeeded_charges_count, 1);
    assert.equal(hist.summary.failed_charges_count, 1);
    assert.equal(hist.transactions[0].gateway, 'razorpay');
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  }
});
