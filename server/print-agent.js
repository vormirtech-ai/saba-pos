/**
 * The printer program, for a restaurant whose phones sign in with staff logins.
 *
 * A phone's browser cannot reach a printer on the restaurant's network. So this
 * runs on one computer there (the restaurant laptop), signed in with a staff
 * login of its own. It watches the shared records and prints each KOT, and
 * each bill, that somebody asked to print, on the printers the Admin listed
 * under Configuration, Printers. Phones then skip their own print window.
 *
 * Invariants:
 *  - It only reads the shared records. It never writes them.
 *  - A ticket prints once on each printer. What was printed is kept on this
 *    computer, per ticket and per printer, so a restart never prints it again.
 *    Asking again (Reprint, or KOT & Print on the same KOT) prints it again.
 *  - A printer that is off is tried again, but a ticket asked for more than
 *    STALE_MS ago is dropped: a KOT that arrives an hour late does harm.
 *  - Run it on one computer only, or tickets print once on each.
 */
import { createAccounts } from '../app/src/shared/accounts.js';
import { billRows, kotRows } from '../app/src/shared/receipt.js';
import { orderLabel, settingsOf } from '../app/src/shared/orders.js';
import { deliver, encode } from './printer.js';

const OVERLAP_MS = 10_000;
const PAGE = 500;
export const STALE_MS = 15 * 60_000;
/** On the very first start, only tickets asked for this recently still print. */
export const FRESH_MS = 2 * 60_000;
/** What was printed is remembered this long, longer than any table stays open. */
const KEEP_MS = 3 * 24 * 60 * 60_000;
const SELECT = 'saba_sync?select=kind,ref,payload,deleted,updated_at&kind=in.(%22orders%22,%22settings%22)';

/**
 * `state` is what survives a restart ({ session, cursor, printed, started });
 * `save(state)` keeps it. `send(printer, bytes)` must reject if it failed.
 */
export function createPrintAgent({
  url, key, state = {}, save = () => {}, fetch = globalThis.fetch, now = Date.now, log = console.log, send = deliver,
}) {
  const accounts = createAccounts({ url, key, fetch, now });
  state.printed ||= {};
  const orders = new Map(); // id -> { order, askedAt }
  let settings = settingsOf({ get: () => null });
  const failing = new Map(); // printer name -> message, to log an outage once
  let firstStart = !state.started;
  let skew = 0;
  const serverNow = () => now() + skew;

  async function request(path) {
    const stop = new AbortController();
    const alarm = setTimeout(() => stop.abort(), 15_000);
    try {
      const response = await fetch(`${url}/rest/v1/${path}`, {
        signal: stop.signal, redirect: 'error',
        headers: { apikey: key, authorization: `Bearer ${state.session.access}` },
      });
      // Judge "too long ago" by the database's clock: this computer's may be wrong.
      const told = Date.parse(response.headers.get('date') || '');
      if (told) skew = told - now();
      if (response.status === 401) return { ok: false, signIn: true };
      if (!response.ok) return { ok: false, error: `the database answered ${response.status}` };
      return { ok: true, data: await response.json() };
    } catch (error) {
      return { ok: false, error: error.name === 'AbortError' ? 'the database took too long' : 'the database could not be reached' };
    } finally {
      clearTimeout(alarm);
    }
  }

  /** Signs in and checks that the login is active staff. Returns their staff row. */
  async function signIn(login, password) {
    const session = await accounts.signIn(login, password);
    const me = await accounts.me(session);
    if (!me) throw new Error('This login is not on the staff list, or has been switched off. Ask the Admin.');
    state.session = session;
    save(state);
    return me;
  }

  /** Keeps the session fresh. Returns false when somebody has to sign in again. */
  async function keepSession() {
    if (!state.session?.refresh) return false;
    if (state.session.expires - now() > 5 * 60_000) return true;
    const next = await accounts.refresh(state.session);
    if (!next) return false;
    state.session = next;
    save(state);
    return true;
  }

  function take(rows) {
    for (const row of rows) {
      if (row.kind === 'settings' && row.ref === 'main' && !row.deleted) settings = settingsOf({ get: () => row.payload });
      if (row.kind !== 'orders') continue;
      if (row.deleted || !row.payload?.id) orders.delete(row.ref);
      else orders.set(row.ref, { order: row.payload, askedAt: Date.parse(row.updated_at) || serverNow() });
    }
  }

  async function pull() {
    const from = state.cursor ? new Date(Date.parse(state.cursor) - OVERLAP_MS).toISOString() : '1970-01-01T00:00:00Z';
    let cursor = from;
    for (let offset = 0; ; offset += PAGE) {
      const page = await request(`${SELECT}&updated_at=gt.${encodeURIComponent(from)}&order=updated_at.asc,kind.asc,ref.asc&limit=${PAGE}&offset=${offset}`);
      if (!page.ok) return page;
      take(page.data);
      if (page.data.length) cursor = page.data[page.data.length - 1].updated_at;
      if (page.data.length < PAGE) break;
    }
    if (!state.cursor || Date.parse(cursor) > Date.parse(state.cursor)) state.cursor = cursor;
    return { ok: true };
  }

  /** What should be on paper: one job per ticket, per printer, per time asked. */
  function wanted() {
    const jobs = [];
    const printers = settings.printers || [];
    for (const { order, askedAt } of orders.values()) {
      for (const printer of printers) {
        if (printer.role === 'KOT') {
          for (const kot of order.kots || []) {
            if (!(kot.printCount > 0) || kot.status === 'CANCELLED') continue;
            jobs.push({
              key: `kot:${kot.id}@${printer.name}`, times: kot.printCount, askedAt, printer,
              label: `KOT ${kot.no} (${orderLabel(order)})`,
              rows: () => kotRows(order, kot, settings, { groupIds: printer.groupIds || [] }),
            });
          }
        } else if (printer.role === 'BILL' && order.bill && order.printCount > 0) {
          jobs.push({
            key: `bill:${order.id}@${printer.name}`, times: order.printCount, askedAt, printer,
            label: `bill ${order.bill.text}`,
            rows: () => billRows(order, settings, { language: 'en' }), // the printer has no Hindi letters
          });
        }
      }
    }
    return jobs;
  }

  async function printAll() {
    let changed = false;
    const window = firstStart ? FRESH_MS : STALE_MS;
    for (const job of wanted()) {
      const done = state.printed[job.key]?.[0] || 0;
      if (job.times <= done) continue;
      if (serverNow() - job.askedAt > window) {
        if (!firstStart) log(`Skipped ${job.label} on ${job.printer.name}: it was asked for too long ago.`);
        state.printed[job.key] = [job.times, now()];
        changed = true;
        continue;
      }
      const rows = job.rows();
      if (rows.length) {
        try {
          await send(job.printer, encode(rows, job.printer.width || 48));
          if (failing.delete(job.printer.name)) log(`Printer ${job.printer.name} is working again.`);
          log(`Printed ${job.label} on ${job.printer.name}.`);
        } catch (error) {
          if (failing.get(job.printer.name) !== error.message) log(`Printer ${job.printer.name} is not working: ${error.message}. Trying again.`);
          failing.set(job.printer.name, error.message);
          continue; // stays wanted, so the next round tries again
        }
      }
      state.printed[job.key] = [job.times, now()];
      changed = true;
    }
    // Nothing older can need printing unless it changes, and a change brings it back.
    for (const [id, { askedAt }] of orders) if (serverNow() - askedAt > STALE_MS) orders.delete(id);
    if (firstStart) { state.started = now(); firstStart = false; changed = true; }
    return changed;
  }

  /** Forget what was printed long ago, so the file stays small. */
  function prune() {
    let changed = false;
    for (const [name, [, at]] of Object.entries(state.printed)) {
      if (now() - at > KEEP_MS) { delete state.printed[name]; changed = true; }
    }
    return changed;
  }

  /** One round: catch up and print. Returns what happened, for the screen. */
  async function tick() {
    if (!(await keepSession())) return { signIn: true };
    const before = state.cursor;
    const pulled = await pull();
    if (pulled.signIn) return { signIn: true };
    if (!pulled.ok) return { error: pulled.error };
    const printed = await printAll();
    if (prune() || printed || state.cursor !== before) save(state);
    return { ok: true, printers: (settings.printers || []).map((p) => p.name) };
  }

  return { signIn, tick, state, signedIn: () => Boolean(state.session?.refresh) };
}
