const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
let server;
let base;
let tmpDir;
let submissionsFile;
let crmFile;
let cookie = '';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('test server did not become ready');
}

async function req(method, urlPath, body, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (cookie && !opts.noCookie) headers.Cookie = cookie;
  const res = await fetch(base + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  const setCookie = res.headers.get('set-cookie');
  if (setCookie && !opts.noCookie) cookie = setCookie.split(';')[0];
  return { status: res.status, json, text };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-crm-test-'));
  submissionsFile = path.join(tmpDir, 'submissions.json');
  crmFile = path.join(tmpDir, 'crm.json');
  fs.writeFileSync(submissionsFile, JSON.stringify([
    {
      id: 'legacy-seed-1',
      receivedAt: '2026-01-01T00:00:00.000Z',
      name: 'Legacy Larry',
      email: 'larry@example.com',
      phone: '4165550111',
      service: 'Residential Cleaning',
      message: 'Seeded legacy enquiry without status',
    },
    {
      id: 'legacy-seed-2',
      receivedAt: '2026-01-02T00:00:00.000Z',
      name: 'Legacy Lena',
      email: 'lena@example.com',
      phone: '4165550112',
      service: 'Deep Cleaning',
      message: 'Seeded accepted legacy enquiry',
      status: 'accepted',
      notes: 'legacy note',
      updatedAt: '2026-01-03T00:00:00.000Z',
    },
  ], null, 2));

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    ADMIN_PASSWORD: 'test-admin-pass-123',
    ADMIN_SESSION_SECRET: 'test-secret-0123456789abcdef',
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASS: '',
    SUBMISSIONS_DATA_FILE: submissionsFile,
    CRM_DATA_FILE: crmFile,
  };
  delete env.VERCEL;
  delete env.UPSTASH_REDIS_REST_URL;
  delete env.UPSTASH_REDIS_REST_TOKEN;

  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  server.stdout.on('data', (chunk) => { output += chunk; });
  server.stderr.on('data', (chunk) => { output += chunk; });
  try {
    await waitForHealth();
  } catch (err) {
    throw new Error(`server failed to start: ${output}`);
  }
});

after(async () => {
  if (server) server.kill();
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Pure Cleaning CRM end-to-end', async (t) => {
  let customer;
  let lead;
  let quote;
  let job;
  let websiteSubmissionId;

  await t.test('admin endpoints require authentication and admin login works', async () => {
    for (const path of ['/api/crm/customers', '/api/crm/leads', '/api/crm/quotes', '/api/crm/jobs', '/api/crm/payments', '/api/crm/overview']) {
      const res = await req('GET', path, undefined, { noCookie: true });
      assert.equal(res.status, 401, path);
      assert.equal(res.json.ok, false);
    }
    const wrong = await req('POST', '/api/admin/login', { password: 'wrong-password' }, { noCookie: true });
    assert.equal(wrong.status, 401);
    const login = await req('POST', '/api/admin/login', { password: 'test-admin-pass-123' });
    assert.equal(login.status, 200);
    assert.ok(cookie.startsWith('pure_admin_session='));
  });

  await t.test('manual customer creation ignores mass assignment and warns on duplicates', async () => {
    const res = await req('POST', '/api/crm/customers', {
      id: 'spoofed-id',
      version: 99,
      createdAt: '1970-01-01T00:00:00.000Z',
      statusHistory: [{ status: 'hacked', at: '1970-01-01T00:00:00.000Z' }],
      firstName: 'Ada',
      lastName: 'Lovelace',
      phone: '4165550101',
      email: 'ada@example.com',
      serviceAddress: '1 Main St',
      billingAddress: '9 Billing Rd',
      type: 'residential',
      notes: 'VIP customer',
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    customer = res.json.customer;
    assert.notEqual(customer.id, 'spoofed-id');
    assert.equal(customer.version, 1);
    assert.notEqual(customer.createdAt, '1970-01-01T00:00:00.000Z');

    const dup = await req('POST', '/api/crm/customers', {
      firstName: 'Ada Clone',
      lastName: 'L',
      phone: '4165550101',
      email: 'ADA@example.com',
      serviceAddress: '2 Main St',
      type: 'residential',
    });
    assert.equal(dup.status, 201);
    assert.ok(dup.json.warnings.length >= 2, JSON.stringify(dup.json.warnings));

    const invalid = await req('POST', '/api/crm/customers', { firstName: 'No Contact', phone: '', email: 'not-an-email' });
    assert.equal(invalid.status, 400);
  });

  await t.test('idempotency keys deduplicate duplicate create requests', async () => {
    const beforeList = await req('GET', '/api/crm/customers');
    const payload = {
      firstName: 'Ida',
      lastName: 'Idempotent',
      phone: '4165550177',
      email: 'ida@example.com',
      serviceAddress: '7 Retry Ave',
      type: 'commercial',
      idempotencyKey: 'customer-retry-1',
    };
    const first = await req('POST', '/api/crm/customers', payload, { headers: { 'Idempotency-Key': 'customer-retry-1' } });
    const second = await req('POST', '/api/crm/customers', payload, { headers: { 'Idempotency-Key': 'customer-retry-1' } });
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.json.customer.id, first.json.customer.id);
    assert.equal(second.json.deduplicated, true);
    const afterList = await req('GET', '/api/crm/customers');
    assert.equal(afterList.json.customers.length, beforeList.json.customers.length + 1);
  });

  await t.test('manual lead creation tracks source and validates transitions', async () => {
    const res = await req('POST', '/api/crm/leads', {
      source: 'phone',
      customerId: customer.id,
      requestedService: 'Deep Cleaning',
      serviceAddress: '1 Main St',
      estimatedValue: 300,
      notes: 'Called about spring clean',
      status: 'converted',
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    lead = res.json.lead;
    assert.equal(lead.source, 'phone');
    assert.equal(lead.status, 'new');

    const badSource = await req('POST', '/api/crm/leads', { source: 'telepathy', phone: '4165550100', firstName: 'Nope' });
    assert.equal(badSource.status, 400);

    const sms = await req('POST', '/api/crm/leads', {
      source: 'sms',
      firstName: 'Sam',
      lastName: 'Text',
      phone: '4165550123',
      requestedService: 'Commercial Cleaning',
    });
    assert.equal(sms.status, 201);
    assert.equal(sms.json.lead.source, 'sms');
    assert.equal(sms.json.lead.customerId, null);

    const qualified = await req('POST', `/api/crm/leads/${lead.id}/status`, { status: 'qualified' });
    assert.equal(qualified.status, 200);
    assert.equal(qualified.json.lead.status, 'qualified');

    const convertedDirect = await req('POST', `/api/crm/leads/${lead.id}/status`, { status: 'converted' });
    assert.equal(convertedDirect.status, 409);
  });

  await t.test('existing website enquiries remain visible and convert without duplicates', async () => {
    const beforeRes = await req('GET', '/api/crm/leads?search=Legacy');
    assert.equal(beforeRes.status, 200);
    assert.ok(beforeRes.json.items.some((item) => item.kind === 'legacy' && item.legacySubmissionId === 'legacy-seed-1'));
    assert.ok(beforeRes.json.items.some((item) => item.kind === 'legacy' && item.legacySubmissionId === 'legacy-seed-2' && item.legacyStatus === 'accepted'));

    const first = await req('POST', '/api/crm/leads/from-submission/legacy-seed-1', {});
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.equal(first.json.lead.source, 'website');
    assert.equal(first.json.lead.legacySubmissionId, 'legacy-seed-1');

    const second = await req('POST', '/api/crm/leads/from-submission/legacy-seed-1', {});
    assert.equal(second.status, 200);
    assert.equal(second.json.lead.id, first.json.lead.id);

    const afterRes = await req('GET', '/api/crm/leads?search=Legacy');
    assert.ok(!afterRes.json.items.some((item) => item.kind === 'legacy' && item.legacySubmissionId === 'legacy-seed-1'));
    assert.ok(afterRes.json.items.some((item) => item.kind === 'crm' && item.legacySubmissionId === 'legacy-seed-1'));
    assert.ok(afterRes.json.items.some((item) => item.kind === 'legacy' && item.legacySubmissionId === 'legacy-seed-2'));
  });

  await t.test('website submissions automatically create leads and preserve public response', async () => {
    const res = await req('POST', '/api/contact', {
      name: 'Website Wendy',
      email: 'wendy@example.com',
      phone: '4165550199',
      service: 'Residential Cleaning',
      message: 'Please clean my condo',
      notes: 'should be ignored by public form',
      status: 'accepted',
    }, { noCookie: true });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.ok, true);
    assert.ok(res.json.id);
    assert.equal(res.json.quote, undefined);
    assert.equal(res.json.lead, undefined);
    websiteSubmissionId = res.json.id;

    const leads = await req('GET', '/api/crm/leads?search=Wendy');
    assert.ok(leads.json.items.some((item) => item.source === 'website' && item.legacySubmissionId === websiteSubmissionId && item.requestedService === 'Residential Cleaning'));
  });

  await t.test('lead converts to one draft quote and quote lifecycle is guarded', async () => {
    const badDeposit = await req('POST', `/api/crm/leads/${lead.id}/convert-to-quote`, {
      customerId: customer.id,
      service: 'Deep Cleaning',
      estimatedPrice: 100,
      depositAmount: 101,
    });
    assert.equal(badDeposit.status, 400);

    const res = await req('POST', `/api/crm/leads/${lead.id}/convert-to-quote`, {
      customerId: customer.id,
      service: 'Deep Cleaning',
      propertyType: 'Residential',
      bedrooms: 3,
      bathrooms: 2,
      approximateSize: '1200 sq ft',
      description: 'Full deep clean',
      specialRequirements: 'Dog will be present',
      estimatedPrice: 300,
      depositAmount: 100,
      expiryDate: '2099-01-01',
      serviceAddress: '1 Main St',
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    quote = res.json.quote;
    assert.equal(quote.status, 'draft');
    assert.equal(quote.originLeadId, lead.id);
    assert.equal(quote.acceptedAt, null);
    assert.equal(res.json.lead.status, 'converted');

    const again = await req('POST', `/api/crm/leads/${lead.id}/convert-to-quote`, {
      customerId: customer.id,
      service: 'Deep Cleaning',
      estimatedPrice: 999,
      depositAmount: 0,
    });
    assert.equal(again.status, 200);
    assert.equal(again.json.quote.id, quote.id);
    assert.equal(again.json.quote.estimatedPrice, 300);

    const draftJob = await req('POST', `/api/crm/quotes/${quote.id}/convert-to-job`, { scheduledDate: '2099-06-01', startTime: '09:00' });
    assert.equal(draftJob.status, 409);

    const secondQuote = await req('POST', '/api/crm/quotes', {
      customerId: customer.id,
      service: 'Commercial Cleaning',
      propertyType: 'Commercial',
      estimatedPrice: 500,
      depositAmount: 0,
      expiryDate: '2099-02-01',
    });
    assert.equal(secondQuote.status, 201);
    assert.equal(secondQuote.json.quote.customerId, customer.id);

    const invalidTransition = await req('POST', `/api/crm/quotes/${quote.id}/status`, { status: 'accepted' });
    assert.equal(invalidTransition.status, 200);
    const acceptedToSent = await req('POST', `/api/crm/quotes/${quote.id}/status`, { status: 'sent' });
    assert.equal(acceptedToSent.status, 409);
  });

  await t.test('quote edit locks finalized/accepted commercial fields and ignores mass assignment', async () => {
    const quoteRes = await req('GET', `/api/crm/quotes/${quote.id}`);
    const beforeVersion = quoteRes.json.quote.version;
    const patch = await req('PATCH', `/api/crm/quotes/${quote.id}`, {
      id: 'spoofed',
      version: 999,
      originLeadId: 'spoofed-lead',
      statusHistory: [],
      notes: 'Updated internal note',
      estimatedPrice: 301,
    });
    assert.equal(patch.status, 409, JSON.stringify(patch.json));
    const notesOnly = await req('PATCH', `/api/crm/quotes/${quote.id}`, {
      id: 'spoofed',
      version: 999,
      originLeadId: 'spoofed-lead',
      statusHistory: [],
      originQuoteId: 'spoofed',
      notes: 'Updated internal note',
    });
    assert.equal(notesOnly.status, 200, JSON.stringify(notesOnly.json));
    assert.equal(notesOnly.json.quote.id, quote.id);
    assert.equal(notesOnly.json.quote.originLeadId, lead.id);
    assert.equal(notesOnly.json.quote.version, beforeVersion + 1);
    assert.ok(notesOnly.json.quote.statusHistory.length >= 2);
  });

  await t.test('accepted quote converts to a linked job and manual jobs need no quote', async () => {
    const res = await req('POST', `/api/crm/quotes/${quote.id}/convert-to-job`, {
      scheduledDate: '2099-06-01',
      startTime: '09:00',
      estimatedDurationMinutes: 120,
      assignedTo: 'Team A',
      instructions: 'Bring eco products',
      idempotencyKey: 'quote-job-convert-1',
    }, { headers: { 'Idempotency-Key': 'quote-job-convert-1' } });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    job = res.json.job;
    assert.equal(job.originQuoteId, quote.id);
    assert.equal(job.customerId, customer.id);
    assert.equal(job.status, 'scheduled');
    assert.equal(job.quotedAmount, 300);
    assert.equal(job.depositAmount, 100);

    const dupe = await req('POST', `/api/crm/quotes/${quote.id}/convert-to-job`, {
      scheduledDate: '2099-06-01',
      startTime: '09:00',
      estimatedDurationMinutes: 120,
      assignedTo: 'Team A',
      idempotencyKey: 'quote-job-convert-1',
    }, { headers: { 'Idempotency-Key': 'quote-job-convert-1' } });
    assert.equal(dupe.status, 200);
    assert.equal(dupe.json.job.id, job.id);

    const manual = await req('POST', '/api/crm/jobs', {
      customerId: customer.id,
      service: 'Residential Cleaning',
      serviceAddress: '1 Main St',
      quotedAmount: 150,
      depositAmount: 0,
    });
    assert.equal(manual.status, 201, JSON.stringify(manual.json));
    assert.equal(manual.json.job.status, 'unscheduled');
    assert.equal(manual.json.job.originQuoteId, null);

    const unscheduled = manual.json.job;
    const scheduleWithoutDetails = await req('POST', `/api/crm/jobs/${unscheduled.id}/status`, { status: 'scheduled' });
    assert.equal(scheduleWithoutDetails.status, 400);

    const customerDetail = await req('GET', `/api/crm/customers/${customer.id}`);
    assert.ok(customerDetail.json.quotes.length >= 2);
    assert.ok(customerDetail.json.jobs.length >= 2);
  });

  await t.test('job scheduling warns on detectable double-booking and reschedules', async () => {
    const conflict = await req('POST', '/api/crm/jobs', {
      customerId: customer.id,
      service: 'Commercial Cleaning',
      scheduledDate: '2099-06-01',
      startTime: '10:00',
      estimatedDurationMinutes: 60,
      assignedTo: 'Team A',
      quotedAmount: 200,
    });
    assert.equal(conflict.status, 201, JSON.stringify(conflict.json));
    assert.ok(conflict.json.warnings && conflict.json.warnings.length >= 1, JSON.stringify(conflict.json.warnings));

    const reschedule = await req('POST', `/api/crm/jobs/${job.id}/reschedule`, {
      scheduledDate: '2099-06-02',
      startTime: '13:00',
      estimatedDurationMinutes: 90,
      assignedTo: 'Team B',
    });
    assert.equal(reschedule.status, 200, JSON.stringify(reschedule.json));
    assert.equal(reschedule.json.job.scheduledDate, '2099-06-02');
    assert.equal(reschedule.json.job.status, 'scheduled');
    assert.ok(reschedule.json.job.statusHistory.some((entry) => entry.action === 'rescheduled'));
  });

  await t.test('job lifecycle requires final price and preserves status history', async () => {
    const confirmed = await req('POST', `/api/crm/jobs/${job.id}/status`, { status: 'confirmed' });
    assert.equal(confirmed.status, 200);
    const started = await req('POST', `/api/crm/jobs/${job.id}/status`, { status: 'in_progress' });
    assert.equal(started.status, 200);

    const completeNoPrice = await req('POST', `/api/crm/jobs/${job.id}/status`, { status: 'completed' });
    assert.equal(completeNoPrice.status, 400);

    const completed = await req('POST', `/api/crm/jobs/${job.id}/status`, { status: 'completed', finalPrice: 300, completionDate: '2099-06-02' });
    assert.equal(completed.status, 200, JSON.stringify(completed.json));
    assert.equal(completed.json.job.status, 'completed');
    assert.equal(completed.json.job.finalPrice, 300);
    assert.equal(completed.json.job.completionDate, '2099-06-02');
    assert.ok(completed.json.job.statusHistory.length >= 4);

    const invalid = await req('POST', `/api/crm/jobs/${job.id}/status`, { status: 'cancelled' });
    assert.equal(invalid.status, 409);
  });

  await t.test('payment calculations cover deposit, partial, paid, refund and outstanding', async () => {
    const badAmount = await req('POST', '/api/crm/payments', { jobId: job.id, amount: 0, method: 'Cash' });
    assert.equal(badAmount.status, 400);

    const deposit = await req('POST', '/api/crm/payments', { jobId: job.id, amount: 100, method: 'Card', paymentDate: '2099-05-01', reference: 'dep-1' });
    assert.equal(deposit.status, 201, JSON.stringify(deposit.json));
    assert.equal(deposit.json.job.amountPaid, 100);
    assert.equal(deposit.json.job.paymentStatus, 'deposit_paid');
    assert.equal(deposit.json.job.outstandingBalance, 200);

    const partial = await req('POST', '/api/crm/payments', { jobId: job.id, amount: 50, method: 'Cash', paymentDate: '2099-06-02' });
    assert.equal(partial.status, 201);
    assert.equal(partial.json.job.amountPaid, 150);
    assert.equal(partial.json.job.paymentStatus, 'partially_paid');
    assert.equal(partial.json.job.outstandingBalance, 150);

    const refund = await req('POST', '/api/crm/payments', { jobId: job.id, amount: 50, kind: 'refund', method: 'Cash', paymentDate: '2099-06-03', reference: 'goodwill' });
    assert.equal(refund.status, 201);
    assert.equal(refund.json.job.amountPaid, 100);
    assert.equal(refund.json.job.outstandingBalance, 200);

    const final = await req('POST', '/api/crm/payments', { jobId: job.id, amount: 200, method: 'Bank transfer', paymentDate: '2099-06-02', reference: 'final' });
    assert.equal(final.status, 201);
    assert.equal(final.json.job.amountPaid, 300);
    assert.equal(final.json.job.paymentStatus, 'paid');
    assert.equal(final.json.job.outstandingBalance, 0);

    const payments = await req('GET', `/api/crm/payments?jobId=${job.id}`);
    assert.equal(payments.json.count, 4);
  });

  await t.test('overview distinguishes completed revenue from accepted quote value and calendar lists jobs', async () => {
    const overview = await req('GET', '/api/crm/overview');
    assert.equal(overview.status, 200);
    assert.equal(overview.json.metrics.completedJobs, 1);
    assert.equal(overview.json.metrics.completedRevenue, 300);
    assert.ok(overview.json.metrics.acceptedQuoteValue >= 300);
    assert.ok(overview.json.metrics.newLeads >= 1);

    const calendar = await req('GET', '/api/crm/calendar?from=2099-06-01&to=2099-06-03');
    assert.equal(calendar.status, 200);
    assert.ok(calendar.json.jobs.some((item) => item.id === job.id && item.customerName.includes('Ada')));
  });

  await t.test('concurrent cross-field updates merge and conflicting status updates produce one winner', async () => {
    const concurrentQuote = await req('POST', '/api/crm/quotes', {
      customerId: customer.id,
      service: 'Recurring Plan',
      estimatedPrice: 800,
      depositAmount: 0,
      expiryDate: '2099-03-01',
      description: 'Weekly recurring clean',
    });
    assert.equal(concurrentQuote.status, 201);
    const cq = concurrentQuote.json.quote;

    const [statusRes, patchRes] = await Promise.all([
      req('POST', `/api/crm/quotes/${cq.id}/status`, { status: 'sent' }),
      req('PATCH', `/api/crm/quotes/${cq.id}`, { notes: 'Concurrent note', specialRequirements: 'Concurrent special requirement' }),
    ]);
    assert.equal(statusRes.status, 200, JSON.stringify(statusRes.json));
    assert.equal(patchRes.status, 200, JSON.stringify(patchRes.json));
    const after = await req('GET', `/api/crm/quotes/${cq.id}`);
    assert.equal(after.json.quote.status, 'sent');
    assert.equal(after.json.quote.notes, 'Concurrent note');
    assert.equal(after.json.quote.specialRequirements, 'Concurrent special requirement');

    const conflictQuote = await req('POST', '/api/crm/quotes', {
      customerId: customer.id,
      service: 'Move In / Move Out',
      estimatedPrice: 400,
      depositAmount: 0,
      expiryDate: '2099-04-01',
    });
    const target = conflictQuote.json.quote;
    const results = await Promise.all([
      req('POST', `/api/crm/quotes/${target.id}/status`, { status: 'accepted' }),
      req('POST', `/api/crm/quotes/${target.id}/status`, { status: 'expired' }),
    ]);
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 409], JSON.stringify(results.map((r) => r.json)));
  });

  await t.test('storage corruption fails closed with 503 and recovers after restore', async () => {
    const crmBackup = fs.readFileSync(crmFile, 'utf8');
    const submissionsBackup = fs.readFileSync(submissionsFile, 'utf8');
    try {
      fs.writeFileSync(crmFile, '{corrupt json', 'utf8');
      const badCrm = await req('GET', '/api/crm/customers');
      assert.equal(badCrm.status, 503);
      assert.ok(String(badCrm.json.error).includes('could not be read'));
      const blockedCreate = await req('POST', '/api/crm/customers', { firstName: 'Should', lastName: 'NotSave', phone: '4165550999' });
      assert.equal(blockedCreate.status, 503);
      assert.equal(fs.readFileSync(crmFile, 'utf8'), '{corrupt json');

      fs.writeFileSync(crmFile, crmBackup, 'utf8');
      fs.writeFileSync(submissionsFile, '{corrupt submissions', 'utf8');
      const badLeads = await req('GET', '/api/crm/leads');
      assert.equal(badLeads.status, 503);
    } finally {
      fs.writeFileSync(crmFile, crmBackup, 'utf8');
      fs.writeFileSync(submissionsFile, submissionsBackup, 'utf8');
    }
    const recovered = await req('GET', '/api/crm/customers');
    assert.equal(recovered.status, 200);
  });

  await t.test('admin UI shell exposes CRM sections and public pages still work', async () => {
    const admin = await req('GET', '/admin', undefined, { noCookie: true });
    assert.equal(admin.status, 200);
    for (const marker of [
      'section-overview', 'section-leads', 'section-quotes', 'section-jobs', 'section-customers', 'section-calendar', 'section-payments',
      'create-customer', 'create-lead', 'create-quote', 'create-job', 'record-payment', 'calendar-body', 'entity-modal',
    ]) {
      assert.ok(admin.text.includes(`id="${marker}"`), marker);
    }
    const home = await req('GET', '/', undefined, { noCookie: true });
    assert.equal(home.status, 200);
    assert.ok(home.text.includes('Pure Cleaning'));
  });
});
