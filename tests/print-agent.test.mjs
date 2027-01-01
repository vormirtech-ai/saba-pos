import { createServer } from 'node:net';
import { suite, test, equal, ok, nextPort } from './kit.mjs';
import { memoryStore, uid, opId, dish, dine } from './helpers.mjs';
import { startMock } from './mock-postgrest.mjs';
import { createTill } from '../app/src/shared/till.js';
import { createCloud } from '../app/src/shared/sync.js';
import { sharedLogins } from '../app/src/net/client.js';
import { allowed } from '../app/src/shared/config.js';
import { Refusal } from '../app/src/shared/unit.js';
import { crypto } from '../server/crypto.js';
import { createPrintAgent } from '../server/print-agent.js';

suite('printer program');

const saved = new Map();
globalThis.localStorage ||= {
  getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, String(value)), removeItem: (key) => saved.delete(key),
};

async function phone(mock) {
  const store = memoryStore();
  const till = await createTill({ store, crypto, uid, host: 'browser' });
  const cloud = createCloud({ till });
  let me = null;
  const needs = async (ability) => {
    if (!allowed(me, ability)) throw new Refusal('Only the Admin can do that.', { code: 'FORBIDDEN' });
    return me;
  };
  const execute = (name, args) => till.execute(name, args, { user: me, opId: opId() });
  const accounts = await sharedLogins({ till, cloud, url: mock.url, key: mock.key, needs, execute });
  return {
    till, cloud, accounts, do: execute,
    signIn: async (login, password) => { me = await accounts.signIn(login, password); return me; },
    setUp: async (values) => { me = await accounts.setUp(values); return me; },
  };
}

/** A network printer: it keeps what each connection sent, as text. */
async function fakePrinter() {
  const port = nextPort();
  const tickets = [];
  const server = createServer((socket) => {
    const parts = [];
    socket.on('data', (part) => parts.push(part));
    socket.on('end', () => { tickets.push(Buffer.concat(parts).toString('latin1')); socket.end(); });
  });
  await new Promise((resolve) => { server.listen(port, '127.0.0.1', resolve); });
  return { target: `tcp://127.0.0.1:${port}`, tickets, stop: () => new Promise((resolve) => { server.close(resolve); }) };
}

async function restaurant(target) {
  const mock = await startMock({ port: nextPort(), auth: true });
  const admin = await phone(mock);
  await admin.setUp({ code: mock.state.code, name: 'Asha', login: 'Admin', password: 'admin-pass' });
  await admin.accounts.addLogin({ name: 'Ravi', login: 'ravi', role: 'captain', password: 'ravi-pass' });
  await admin.accounts.addLogin({ name: 'Printer', login: 'printer', role: 'kitchen', password: 'printer-pass' });
  await admin.do('saveSettings', { changes: { printers: [{ name: 'Kitchen', role: 'KOT', target, width: 48, groupIds: [] }] } });
  await admin.cloud.syncNow();
  const captain = await phone(mock);
  await captain.signIn('ravi', 'ravi-pass');
  return { mock, admin, captain };
}

const quiet = () => {};

test('KOT & Print on a captain\u2019s phone comes out of the restaurant\u2019s network printer, once', async () => {
  const printer = await fakePrinter();
  const { mock, captain } = await restaurant(printer.target);
  try {
    let state = {};
    const save = (next) => { state = JSON.parse(JSON.stringify(next)); };
    const agent = createPrintAgent({ url: mock.url, key: mock.key, save, log: quiet });
    await agent.signIn('printer', 'printer-pass');

    // Sent without printing: nothing comes out.
    const quietOrder = await captain.do('sendKot', { draft: dine('t2', dish('dal-tadka')) });
    await captain.cloud.syncNow();
    ok((await agent.tick()).ok);
    equal(printer.tickets.length, 0);

    const { orderId } = await captain.do('sendKot', { draft: dine('t3', dish('butter-naan', 2000)), print: true });
    await captain.cloud.syncNow();
    await agent.tick();
    equal(printer.tickets.length, 1);
    ok(printer.tickets[0].includes('KOT 2'), printer.tickets[0]);
    ok(printer.tickets[0].includes('Butter Naan'));
    ok(printer.tickets[0].includes('Table 3'), printer.tickets[0]);
    ok(!printer.tickets[0].includes('DUPLICATE'));

    // Again, and after a restart: it is not printed twice.
    await agent.tick();
    const again = createPrintAgent({ url: mock.url, key: mock.key, state, save, log: quiet });
    await again.tick();
    equal(printer.tickets.length, 1);

    // A reprint asked for on the phone prints, marked as a duplicate.
    const order = captain.till.internal.records.get('orders', orderId);
    await captain.do('markPrinted', { orderId, kotId: order.kots[0].id });
    await captain.cloud.syncNow();
    await again.tick();
    equal(printer.tickets.length, 2);
    ok(printer.tickets[1].includes('DUPLICATE'));
    ok(quietOrder.orderId);
  } finally { await mock.stop(); await printer.stop(); }
});

test('a printer that is off is tried again, and old tickets are never printed', async () => {
  const { mock, captain } = await restaurant('tcp://127.0.0.1:9');
  try {
    // Asked for an hour ago, before the program ever ran: not printed.
    const old = await captain.do('sendKot', { draft: dine('t4', dish('dal-tadka')), print: true });
    await captain.cloud.syncNow();
    const row = mock.rows.get(`orders::${old.orderId}`);
    row.updated_at = new Date(Date.now() - 60 * 60_000).toISOString();

    let down = true;
    const sent = [];
    const send = async (printer, bytes) => {
      if (down) throw new Error('the printer did not answer');
      sent.push(bytes.toString('latin1'));
    };
    const lines = [];
    const agent = createPrintAgent({ url: mock.url, key: mock.key, send, log: (line) => lines.push(line) });
    await agent.signIn('printer', 'printer-pass');
    await agent.tick();
    equal(sent.length, 0);

    await captain.do('sendKot', { draft: dine('t5', dish('butter-naan')), print: true });
    await captain.cloud.syncNow();
    await agent.tick();
    await agent.tick();
    equal(sent.length, 0);
    equal(lines.filter((line) => line.includes('is not working')).length, 1, 'an outage is reported once');

    down = false;
    await agent.tick();
    equal(sent.length, 1);
    ok(sent[0].includes('Butter Naan'));
    ok(lines.some((line) => line.includes('working again')));
  } finally { await mock.stop(); }
});

test('the printer program needs a staff login, and only reads', async () => {
  const { mock } = await restaurant('tcp://127.0.0.1:9');
  try {
    const agent = createPrintAgent({ url: mock.url, key: mock.key, log: quiet });
    let refused = null;
    try { await agent.signIn('printer', 'wrong-pass'); } catch (error) { refused = error; }
    ok(refused, 'a wrong password must be refused');
    equal(agent.signedIn(), false);
    equal((await agent.tick()).signIn, true);

    const rows = mock.rows.size;
    await agent.signIn('printer', 'printer-pass');
    await agent.tick();
    equal(mock.rows.size, rows, 'it must not write records');
  } finally { await mock.stop(); }
});
