import { suite, test, equal, deepEqual, ok, rejects } from './kit.mjs';
import { makeTill, dish, dine, MANAGER_PIN, OWNER_PIN } from './helpers.mjs';

suite('resetting all bills');

const code = (wanted) => (error) => error.code === wanted;

/** A till with a bit of everything a reset should and should not touch. */
async function busyTill() {
  const t = await makeTill();
  const owner = t.as('owner');
  const { id: materialId } = await owner.do('saveMaterial', { material: { name: 'Milk', unit: 'L' } });
  await owner.do('saveRecipe', { recipeId: 'rasmalai:', parts: [{ materialId, qty: 200 }] });
  await owner.do('moveStock', { materialId, type: 'PURCHASE', qty: 5000, note: 'Dairy' });
  const customer = { phone: '9000000004', name: 'Meera' };
  await owner.do('saveCustomer', { customer });
  await owner.do('walletEntry', { customerId: 'cus-9000000004', type: 'TOPUP', paise: 50000, method: 'CASH' });
  const paid = await owner.do('saveBill', {
    draft: { type: 'PICKUP', customer, loyalty: true, lines: [dish('rasmalai', 2000)] }, paid: { method: 'WALLET' },
  });
  await t.as('biller').do('addCash', { type: 'EXPENSE', category: 'Gas', paise: 3000, reason: 'Cylinder' });
  await owner.do('closeDay', { countedPaise: 100000, openingPaise: 100000 });
  await t.as('captain').do('sendKot', { draft: dine('t1', dish('veg-burger')) });
  return { t, owner, materialId, paid };
}

const counts = async (t) => {
  const owner = t.as('owner');
  const { menu } = await owner.ask('snapshot');
  const { customer } = await owner.ask('customer', { id: 'cus-9000000004' });
  return {
    orders: t.till.internal.records.all('orders').length,
    days: (await owner.ask('days')).length,
    cash: (await owner.ask('cash', {})).length,
    wallet: customer.wallet,
    stock: (await owner.ask('stock')).materials[0].qty,
    items: menu.items.length,
    staff: t.till.internal.records.all('users').length,
  };
};

test('the Admin resets every bill with their PIN, and the menu, staff and customers stay', async () => {
  const { t } = await busyTill();
  const before = await counts(t);
  deepEqual([before.orders, before.days, before.cash, before.wallet, before.stock], [2, 1, 1, 45000, 4600]);
  const { token } = await t.till.login({ userId: t.people.manager.id, pin: MANAGER_PIN });

  await rejects(t.till.resetBills({ user: t.people.manager, pin: MANAGER_PIN }), code('FORBIDDEN'));
  await rejects(t.till.resetBills({ user: t.people.owner, pin: '9999' }), /PIN is not right/);
  deepEqual(await counts(t), before, 'a refused reset changes nothing');

  const { cleared } = await t.till.resetBills({ user: t.people.owner, pin: OWNER_PIN });
  equal(cleared, 2);
  deepEqual(await counts(t), {
    // Stock is back to what was bought; the sale that used some is gone.
    orders: 0, days: 0, cash: 0, wallet: 0, stock: 5000, items: before.items, staff: before.staff,
  });
  equal((await t.as('owner').ask('customer', { id: 'cus-9000000004' })).customer.name, 'Meera');
  const [entry] = (await t.as('owner').ask('audit')).filter((row) => row.kind === 'BILLS_RESET');
  ok(entry && entry.by === 'Admin', 'the reset is in the audit trail');
  ok(await t.till.userFor(token), 'nobody is signed out');

  // Numbering starts again, and the till works as before.
  const kot = await t.as('captain').do('sendKot', { draft: dine('t1', dish('veg-burger')) });
  equal(kot.kotNo, 1);
  const next = await t.as('owner').do('saveBill', { draft: { id: kot.orderId } });
  ok(next.billNo.startsWith('1-'), next.billNo);
});

test('too many wrong PINs lock the reset for a while', async () => {
  const { t } = await busyTill();
  for (let i = 0; i < 5; i += 1) await rejects(t.till.resetBills({ user: t.people.owner, pin: '1357' }), /PIN is not right/);
  await rejects(t.till.resetBills({ user: t.people.owner, pin: OWNER_PIN }), code('LOCKED'));
  equal(t.till.internal.records.all('orders').length, 2);
});

test('a till that shares through a database key is not reset on its own', async () => {
  const { t } = await busyTill();
  await t.till.internal.exclusive(async () => {
    const unit = t.till.internal.unit();
    unit.put('device', { id: 'sync', url: 'https://example.supabase.co', key: 'anon' });
    await t.till.internal.commit(unit);
  });
  await rejects(t.till.resetBills({ user: t.people.owner, pin: OWNER_PIN }), /Turn Sharing off first/);
  equal(t.till.internal.records.all('orders').length, 2);
});
