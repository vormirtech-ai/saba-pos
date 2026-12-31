import { suite, test, equal, deepEqual, ok, rejects, throws, nextPort } from './kit.mjs';
import { memoryStore, uid, opId, dish, dine } from './helpers.mjs';
import { startMock } from './mock-postgrest.mjs';
import { createTill } from '../app/src/shared/till.js';
import { createCloud, reconcile } from '../app/src/shared/sync.js';
import { sharedLogins } from '../app/src/net/client.js';
import { loginEmail } from '../app/src/shared/accounts.js';
import { allowed } from '../app/src/shared/config.js';
import { Refusal } from '../app/src/shared/unit.js';
import { crypto } from '../server/crypto.js';

suite('shared logins');

// The browser keeps the sign-in token here; Node has none.
const saved = new Map();
globalThis.localStorage ||= {
  getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, String(value)), removeItem: (key) => saved.delete(key),
};

/** One phone with the site open: its own till in memory, signing in through the mock. */
async function phone(mock) {
  const clock = { at: Date.now() };
  const store = memoryStore();
  const till = await createTill({ store, crypto, uid, host: 'browser', now: () => clock.at });
  const cloud = createCloud({ till });
  let me = null;
  const needs = async (ability) => {
    if (!allowed(me, ability)) throw new Refusal('Only the Admin can do that.', { code: 'FORBIDDEN' });
    return me;
  };
  const execute = (name, args) => { clock.at += 1000; return till.execute(name, args, { user: me, opId: opId() }); };
  const accounts = await sharedLogins({ till, cloud, url: mock.url, key: mock.key, needs, execute });
  return {
    till, cloud, accounts, clock, do: execute,
    ask: (name, args = {}) => till.query(name, args, { user: me }),
    get me() { return me; },
    signIn: async (login, password) => { me = await accounts.signIn(login, password); return me; },
    setUp: async (values) => { me = await accounts.setUp(values); return me; },
  };
}

async function restaurant() {
  const mock = await startMock({ port: nextPort(), auth: true });
  const admin = await phone(mock);
  await admin.setUp({ code: mock.state.code, name: 'Asha', login: 'Admin', password: 'admin-pass' });
  await admin.accounts.addLogin({ name: 'Ravi', login: 'ravi', role: 'captain', password: 'ravi-pass' });
  return { mock, admin };
}

test('a login ID is one name whatever its case, and odd ones are refused', () => {
  equal(loginEmail(' Ravi '), 'ravi@staff.saba-pos.app');
  equal(loginEmail('Owner@Example.com'), 'owner@example.com');
  throws(() => loginEmail('r'), /2 to 31 letters/);
  throws(() => loginEmail('ravi kumar'), /2 to 31 letters/);
});

test('the restaurant is set up once, only with the setup code, and becomes the Admin\u2019s', async () => {
  const mock = await startMock({ port: nextPort(), auth: true });
  try {
    const first = await phone(mock);
    equal(await first.accounts.isStarted(), false);
    await rejects(first.setUp({ code: 'WRONG', name: 'Asha', login: 'admin', password: 'admin-pass' }), /setup code is not right/);
    const me = await first.setUp({ code: mock.state.code.toLowerCase(), name: 'Asha', login: 'admin2', password: 'admin-pass' });
    deepEqual([me.name, me.role], ['Asha', 'owner']);
    equal(await first.accounts.isStarted(), true);
    // Its menu became the restaurant's.
    equal([...mock.rows.values()].filter((row) => row.kind === 'items').length, 247);

    const second = await phone(mock);
    await rejects(second.setUp({ code: mock.state.code, name: 'Mallory', login: 'mallory', password: 'mallory-pass' }), /already set up/);
    await rejects(second.signIn('mallory', 'mallory-pass'), /not on the staff list/);
    equal(second.till.installed(), false, 'a stranger got nothing onto the phone');
  } finally { await mock.stop(); }
});

test('the captain signs in on another phone and gets the same restaurant, with the role the Admin gave', async () => {
  const { mock, admin } = await restaurant();
  try {
    const captain = await phone(mock);
    await rejects(captain.signIn('ravi', 'wrong-pass'), /login ID or password is not right/);
    const me = await captain.signIn('Ravi', 'ravi-pass');
    deepEqual([me.name, me.role], ['Ravi', 'captain']);
    equal((await captain.ask('snapshot')).menu.items.length, 247);
    equal(captain.till.accounts(), true);
    // A role sent by another device as a record never counts.
    equal(captain.till.internal.records.get('users', 'usr-owner').role, 'waiter');
    await rejects(captain.accounts.logins(), /Only the Admin/);
  } finally { await mock.stop(); }
});

test('the captain\u2019s order is billed on one phone and settled by the Admin on another', async () => {
  const { mock, admin } = await restaurant();
  try {
    const captain = await phone(mock);
    await captain.signIn('ravi', 'ravi-pass');
    const { orderId } = await captain.do('sendKot', { draft: dine('t3', dish('butter-naan', 2000)) });
    await captain.cloud.syncNow();

    // The Admin sees it on the table and adds to it.
    await admin.do('sendKot', { draft: { id: orderId, lines: [dish('dal-tadka')] } });
    await admin.cloud.syncNow();
    await captain.cloud.syncNow();
    const { order } = await captain.ask('order', { id: orderId });
    deepEqual(order.lines.map((line) => line.name), ['Butter Naan', 'Dal Tadka']);

    await captain.do('saveBill', { draft: { id: orderId } });
    await rejects(captain.do('settle', { orderId, method: 'CASH', customerPaid: 100000 }), /role cannot do that/i);
    await captain.cloud.syncNow();
    const settled = await admin.do('settle', { orderId, method: 'CASH', customerPaid: 100000 });
    ok(settled.change > 0);
    await admin.cloud.syncNow();
    await captain.cloud.syncNow();
    equal((await captain.ask('order', { id: orderId })).order.status, 'SETTLED');
    equal(mock.rows.get(`orders::${orderId}`).payload.status, 'SETTLED');
  } finally { await mock.stop(); }
});

test('an older copy of an order never replaces a newer one', async () => {
  const shared = { device: 'a', shared: true };
  equal(reconcile('orders', { id: 'o', rev: 5 }, { id: 'o', rev: 4 }, { ...shared, pending: false }), undefined);
  equal(reconcile('orders', { id: 'o', rev: 5 }, { id: 'o', rev: 6 }, { ...shared, pending: true }), undefined);
  deepEqual(reconcile('orders', { id: 'o', rev: 5, origin: 'a' }, { id: 'o', rev: 6, origin: 'a' }, { ...shared, pending: false }), { id: 'o', rev: 6, origin: 'a' });

  const mock = await startMock({ port: nextPort(), auth: true });
  try {
    mock.state.put({ kind: 'orders', ref: 'o', payload: { id: 'o', rev: 6, who: 'b' } });
    mock.state.put({ kind: 'orders', ref: 'o', payload: { id: 'o', rev: 6, who: 'a' } });
    equal(mock.rows.get('orders::o').payload.who, 'b');
  } finally { await mock.stop(); }
});

test('a login the Admin switches off stops working on every phone', async () => {
  const { mock, admin } = await restaurant();
  try {
    const captain = await phone(mock);
    await captain.signIn('ravi', 'ravi-pass');
    const token = globalThis.localStorage.getItem('saba-billing-3e7a.session');
    ok(await captain.till.userFor(token));

    const ravi = (await admin.accounts.logins()).find((row) => row.login === 'ravi');
    await admin.accounts.updateLogin(ravi, { name: 'Ravi', role: 'captain', active: false });
    captain.clock.at += 61_000; // it asks again once a minute
    await captain.cloud.syncNow();
    equal(await captain.till.userFor(token), null);
    equal((await captain.cloud.status()).state, 'error');
    await rejects(captain.signIn('ravi', 'ravi-pass'), /not on the staff list, or has been switched off/);

    // And the Admin can never be left without an Admin.
    const asha = (await admin.accounts.logins()).find((row) => row.role === 'owner');
    await rejects(admin.accounts.updateLogin(asha, { name: 'Asha', role: 'manager', active: true }), /active Admin is needed/);
  } finally { await mock.stop(); }
});

test('a new password from the Admin works, and the sign-in is renewed before it runs out', async () => {
  const { mock, admin } = await restaurant();
  try {
    const ravi = (await admin.accounts.logins()).find((row) => row.login === 'ravi');
    await admin.accounts.setPassword(ravi, 'fresh-pass');
    const captain = await phone(mock);
    await rejects(captain.signIn('ravi', 'ravi-pass'), /not right/);
    mock.state.expiresIn = 60;
    await captain.signIn('ravi', 'fresh-pass');
    const before = captain.till.internal.records.get('device', 'sync').session.access;
    await captain.cloud.syncNow();
    const after = captain.till.internal.records.get('device', 'sync').session.access;
    ok(after !== before, 'the token was renewed');
    equal((await captain.cloud.status()).state, 'shared');
  } finally { await mock.stop(); }
});

const liveRows = (mock, kind) => [...mock.rows.values()].filter((row) => row.kind === kind && !row.deleted);

test('the Admin resets every bill with their password, on every phone and in the database', async () => {
  const { mock, admin } = await restaurant();
  try {
    const captain = await phone(mock);
    await captain.signIn('ravi', 'ravi-pass');
    const { orderId } = await captain.do('sendKot', { draft: dine('t3', dish('butter-naan', 2000)) });
    await captain.cloud.syncNow();
    await admin.cloud.syncNow();
    await admin.do('saveBill', { draft: { id: orderId } });
    await admin.do('settle', { orderId, method: 'CASH', customerPaid: 100000 });
    await admin.cloud.syncNow();
    ok(mock.state.counter > 0);

    await rejects(captain.accounts.resetBills(captain.me, 'ravi-pass'), /Only the Admin/);
    await rejects(admin.accounts.resetBills(admin.me, 'wrong-pass'), /password is not right/);
    equal(liveRows(mock, 'orders').length, 1, 'a refused reset changes nothing');

    // The captain is offline and makes another order, which waits to go up.
    await captain.cloud.syncNow();
    mock.state.down = true;
    const late = await captain.do('sendKot', { draft: dine('t5', dish('dal-tadka')) });
    mock.state.down = false;

    const { cleared } = await admin.accounts.resetBills(admin.me, 'admin-pass');
    equal(cleared, 1);
    equal(liveRows(mock, 'orders').length, 0);
    equal(liveRows(mock, 'ledger').length + liveRows(mock, 'cash').length, 0);
    deepEqual([mock.state.counter, mock.state.resetNo], [0, 1]);
    equal(mock.rows.get(`orders::${orderId}`).payload.id, undefined, 'nothing of the bill is left in the database');
    equal(admin.till.internal.records.all('orders').length, 0);
    ok((await admin.ask('audit')).some((row) => row.kind === 'BILLS_RESET'));

    // The captain comes back: its old bills go, the waiting one is never sent.
    await captain.cloud.syncNow();
    equal(captain.till.internal.records.all('orders').length, 0);
    equal(mock.rows.get(`orders::${late.orderId}`), undefined);
    equal((await captain.ask('snapshot')).menu.items.length, 247, 'the menu stays');
    equal(captain.me.role, 'captain', 'still signed in');

    // Billing starts again at 1, and the new bill reaches the other phone.
    const fresh = await captain.do('sendKot', { draft: dine('t3', dish('butter-naan')) });
    await captain.cloud.syncNow();
    await admin.cloud.syncNow();
    equal((await admin.do('saveBill', { draft: { id: fresh.orderId } })).billNo, '1');
    await admin.cloud.syncNow();
    await captain.cloud.syncNow();
    equal(captain.till.internal.records.all('orders').length, 1);

    // A copy of a wiped bill sent later stays wiped.
    mock.state.put({ kind: 'orders', ref: orderId, payload: { id: orderId, rev: 99 } });
    equal(mock.rows.get(`orders::${orderId}`).deleted, true);
  } finally { await mock.stop(); }
});

test('a phone that joins after a reset keeps what it has, and an old database still syncs', async () => {
  const { mock, admin } = await restaurant();
  try {
    await admin.accounts.resetBills(admin.me, 'admin-pass');
    const captain = await phone(mock);
    // This browser was a till of its own before the restaurant used logins.
    await captain.till.install({ pin: '4826', menu: 'practice' });
    const owner = { id: 'usr-owner', name: 'Admin', role: 'owner' };
    const own = await captain.till.execute('saveBill', { draft: { type: 'PICKUP', lines: [dish('rasmalai')] } }, { user: owner, opId: opId() });
    await captain.signIn('ravi', 'ravi-pass');
    equal(captain.till.internal.records.get('device', 'sync').resetNo, 1);
    ok(captain.till.internal.records.get('orders', own.orderId), 'its own bills are not wiped by a reset made before it joined');
    ok(mock.rows.get(`orders::${own.orderId}`), 'and they go up as before');
    const { orderId } = await captain.do('sendKot', { draft: dine('t3', dish('butter-naan')) });
    await captain.cloud.syncNow();
    ok(mock.rows.get(`orders::${orderId}`), 'a joining phone does not wipe its own new work');

    mock.state.noReset = true; // set up before resets existed
    equal((await captain.cloud.syncNow()).state, 'shared');
    await rejects(admin.accounts.resetBills(admin.me, 'admin-pass'), /newest setup SQL/);
  } finally { await mock.stop(); }
});

test('staff cannot change by hand, with their own login, what their screens do not let them', async () => {
  const { mock, admin } = await restaurant();
  try {
    await admin.cloud.syncNow();
    const captain = await phone(mock);
    await captain.signIn('ravi', 'ravi-pass');
    const { access } = captain.till.internal.records.get('device', 'sync').session;
    const [item] = [...mock.rows.values()].filter((row) => row.kind === 'items' && !row.deleted);
    const send = (rows) => fetch(`${mock.url}/rest/v1/saba_sync?on_conflict=kind,ref`, {
      method: 'POST',
      headers: { apikey: mock.key, authorization: `Bearer ${access}`, 'content-type': 'application/json', prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify(rows),
    });
    const audit = [...mock.rows.values()].find((row) => row.kind === 'audit');
    const answer = await send([
      { kind: 'items', ref: item.ref, payload: { ...item.payload, price: 1 }, deleted: false },
      { kind: 'settings', ref: 'main', payload: { id: 'main', name: 'Hacked' }, deleted: false },
      { kind: 'users', ref: 'usr-x', payload: { id: 'usr-x', name: 'X', role: 'owner', active: true }, deleted: false },
      { kind: 'cash', ref: 'csh-x', payload: { id: 'csh-x', paise: -100000 }, deleted: false },
      { kind: 'audit', ref: audit.ref, payload: { ...audit.payload, text: 'forged' }, deleted: false },
      { kind: 'orders', ref: 'ord-ok', payload: { id: 'ord-ok', rev: 1 }, deleted: false },
    ]);
    equal(answer.ok, true, 'one refused row never holds up the rest');
    deepEqual(mock.rows.get(`items::${item.ref}`).payload, item.payload);
    equal(mock.rows.get('settings::main')?.payload.name, undefined);
    equal(mock.rows.get('users::usr-x'), undefined);
    equal(mock.rows.get('cash::csh-x'), undefined);
    equal(mock.rows.get(`audit::${audit.ref}`).payload.text, audit.payload.text);
    ok(mock.rows.get('orders::ord-ok'), 'what a captain does write still saves');
  } finally { await mock.stop(); }
});
