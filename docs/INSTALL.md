# Installing Saba

## The till computer (server version)

1. Install [Node.js](https://nodejs.org) 22.13 or newer.
2. Copy this folder onto the computer, for example to `C:\saba-pos`.
3. **Windows:** open the folder, click the address bar, type `cmd` and press
   Enter. Run `npm run windows` once. Then double-click **Saba** on the Desktop.
   **Other systems:** run `npm start`.
4. **Write down the Admin PIN.** It is shown only once.
5. Open http://localhost:8080 and sign in.

### "Smart App Control blocked a file"

Windows 11 blocks scripts such as `start.bat` that came from the internet,
including from a ZIP. Do not turn Smart App Control off. Use the shortcut that
`npm run windows` makes: it starts Node.js, which is signed, and it also takes
the internet mark off Saba's files, as ticking **Unblock** in a file's
Properties would. Run it again after copying in a new version of Saba.

Records are kept in `data/saba.db`, and backups in `data/backups`. Never copy
`saba.db` by itself while Saba is running, because recent changes may still be
in the files beside it. Use the backup files instead.

### Other screens

Connect each device to the same wi-fi and open the "On other screens" address
shown when Saba starts, such as `http://192.168.1.20:8080`. If it does not open:

- **Windows Firewall:** allow Node.js on **Private** networks, not Public ones.
- **Address changes:** reserve the till computer's address in the router settings.
- **Guest wi-fi:** it usually blocks devices from reaching each other. Use the staff one.

If you use a full domain name on your own network, add it to `SABA_HOSTS`. Saba
refuses names it does not know, which stops other websites from reaching the till.

### Start again after a power cut

**Windows, simplest:** run `npm run windows -- --startup`. Saba then starts
whenever Windows signs in, so set the computer to sign in by itself.

**Windows, before anyone signs in:** open Task Scheduler and choose Create Task:

- General: **Run whether user is logged on or not**.
- Triggers: **At startup**.
- Actions: start `C:\Program Files\nodejs\node.exe`, with arguments
  `server/main.js`, starting in `C:\saba-pos`.
- Settings: turn off **Stop the task if it runs longer than**, and turn on
  restarting if it fails.

Run Saba by hand first, because the task does not show the first Admin PIN.

**Linux.** Edit the paths and user in [saba.service](saba.service), copy it to
`/etc/systemd/system/`, then run `sudo systemctl enable --now saba`.

### Options

Set these as environment variables:

| Name | Meaning | Normally |
|---|---|---|
| `PORT` | Port number | `8080` |
| `SABA_HOST` | Network address to listen on | all of them |
| `SABA_DATA` | Folder for records and backups | `data` |
| `SABA_HOSTS` | Extra domain names to accept, separated by commas | none |

### Lost Admin PIN

On the till computer, in the Saba folder, run:

```
npm run recover
```

This works while Saba is running. If you set `SABA_DATA`, set it here too. It
cannot be done from another device.

## Printers

Add them under Configuration, Printers.

| Printer | Address |
|---|---|
| Network printer (recommended) | `tcp://192.168.1.50:9100` |
| Windows printer shared from this computer | `\\localhost\PrinterName` |
| Linux USB printer | `/dev/usb/lp0` |

Use a thermal printer that supports ESC/POS, and give a network printer a fixed
address. A kitchen printer can be limited to certain menus. Anything without a
printer opens the print window instead. If a printer stops working, orders carry
on and a warning appears on screen. That slip is not printed automatically
later, so use **Reprint** for bills. For a KOT, read it from Live View.

Customer bills start with the Saba Fine Dine logo; KOTs do not. A thermal
printer prints it as a 32 mm black-and-white picture, which works on 58 mm and
80 mm paper. If the logo changes, replace `app/assets/saba-logo.png` and run
`python tools/print-logo.py app/assets/saba-logo.png server/logo.js logo-preview.png`
(it needs `pip install pillow`).

## One link for every phone (staff logins)

The website (GitHub Pages) can run the whole restaurant: every phone opens the
same link, staff sign in with their own login ID and password, and everyone
works on the same tables, menu and bills. Supabase keeps the logins and the
records. It takes about 10 minutes, once:

1. Create a free project at [supabase.com](https://supabase.com).
2. Open **SQL Editor**, paste all of [`app/saba-setup.sql`](../app/saba-setup.sql)
   and click **Run**. Below the SQL it shows **Your setup code**. Write it down.
3. Open **Authentication, Sign In / Providers, Email**. Keep Email on, and turn
   **Confirm email** off. Staff log in with a login ID, not a real mailbox.
4. Open **Project Settings, API** (or **Connect**) and copy the **Project URL**
   and the **anon public** key. Never use the `service_role` or secret key.
5. On GitHub, open `app/src/cloud.js`, click the pencil, paste the two values
   between the quotes and click **Commit changes** on `main`. The site updates
   in about two minutes.
6. Open the site. Choose **New restaurant? Set it up**, enter the setup code,
   your name, a login ID and a password. You are the Admin. This device's menu
   becomes the restaurant's menu.
7. In **Configuration, Billing User Profile**, choose **+ Add Staff** for each
   person: name, login ID, password and role.
8. On each phone, open the same link and sign in. Nothing else to set up.

Good to know:

- **Only signed-in staff reach the records.** The anon key in `cloud.js` is
  public by design: on its own it opens nothing. Only the Admin can add staff,
  change roles, switch a login off or set a new password. Switching a login off
  signs that person out on every phone within a minute.
- **Every phone works on every table.** When two phones change the same order
  within a few seconds, the later change can be lost, so the app refreshes a
  table before each action. Check the table if it says somebody changed it.
- **No PINs.** Approvals that would ask for a manager's PIN must be done by the
  manager signed in on their own phone. Cancelling a bill needs a login that is
  allowed to cancel.
- **Printing** opens the phone's print window, unless the restaurant computer
  prints for the phones. See **Kitchen printer for the phones** below.
- **Bill numbers** come from Supabase. Offline, a number ends with that phone's
  own code, such as `42-K7P`, so none can repeat.
- **The database checks each role too.** Even with their own login and the
  know-how to send records directly, only the Admin can change settings,
  discounts, offers, staff and Day End; only the Admin and managers the menu,
  tables and stock; and only those who bill the dues, wallets and cash. The
  audit trail can only be added to. Within their own work (orders and the bills
  they are allowed to raise), a member of staff could still change records by
  hand, so give logins only to people you trust with the till.
- **Recommended Supabase settings** (Authentication): Confirm email off;
  anonymous sign-ins and manual linking off; **Minimum password length 8**;
  **magic links and email OTP off** (staff logins are not real mailboxes);
  **Rate Limits**, sign-ins and token refreshes: 30 per 5 minutes. Turn on
  **Prevent use of leaked passwords** if you move to a paid plan. Protect the
  Supabase and GitHub accounts themselves with two-factor sign-in.
- The till computer version does not connect to a database set up this way.
- Free Supabase projects pause after a week without use. Check its current
  limits. Keep backups (Configuration, Backup).

### Kitchen printer for the phones

A phone's browser cannot reach a printer plugged into the restaurant's router.
So one computer in the restaurant (the restaurant laptop) runs the **Saba printer
program**. When anyone taps **KOT & Print** (or **Save & Print**), the program
sees it within 2 seconds and prints it on the network printer. The phone does
not open its print window; it says **KOT 12 sent to the kitchen printer**.

Once:

1. Give the printer a fixed address on the router, such as `192.168.1.50`.
   Most thermal printers print their address when you hold the feed button
   while switching them on.
2. In Saba, as the Admin, open **Configuration, Printers, + Add Printer**:
   name `Kitchen`, **Prints** Kitchen tickets (KOT), **Address**
   `tcp://192.168.1.50:9100`. Add a **Bills** printer too if you want bills
   printed there. Anything with no printer listed still opens the print window.
3. In **Configuration, Billing User Profile, + Add Staff**, make a login just for
   the printer: name `Printer`, login ID `printer`, role **Kitchen**, and a
   password.
4. On the laptop, which must be on the same router as the printer: install
   [Node.js](https://nodejs.org) 22 LTS or newer, and download Saba from GitHub
   (**Code, Download ZIP**) and unzip it.
5. Open the Saba folder, type `cmd` in the address bar and press Enter. Then run
   `npm run windows -- --printer --startup`. This puts a **Saba Printer**
   shortcut on the Desktop and in Startup, so it starts with Windows.
6. Double-click **Saba Printer**. Sign in with the printer login. It shows
   **Ready. Printing on: Kitchen.** Keep its window open (it can be minimised).

Good to know:

- The laptop needs the internet and the printer. If either is down, it keeps
  trying; a KOT asked for more than 15 minutes ago is skipped rather than
  printed late, so read it from **Live View** instead.
- It prints each KOT once, even after a restart. **Reprint** prints it again,
  marked DUPLICATE.
- Run it on **one** computer only, or every KOT prints twice.
- It only reads the records. The password is not saved; the sign-in is kept in
  `data/print-agent.json` on the laptop. To sign in as someone else, close it,
  delete that file and start it again.

**After updating Saba**, run `app/saba-setup.sql` in the Supabase SQL Editor
again. It keeps every record and adds what the new version needs, such as
**Reset All Bills**.

## GitHub Pages (browser version)

1. On GitHub, open **Settings, Pages** and set **Source** to **GitHub Actions**.
   A workflow is not allowed to turn Pages on, so you have to do this once.
2. Push to `main`. When the tests pass, the `app` folder is published. If the
   first run happened before step 1, open **Actions** and run it again.

Pages needs a public repository, unless your GitHub plan includes it for private
ones. To use another static host, copy the `app` folder to it and use https.
Keep only one workflow that publishes to Pages.

All of your GitHub Pages sites share the same browser storage. Saba uses its own
names there, but **clearing one site's data clears it for all of them**. Save a
backup first. Do not publish a second copy of Saba on the same account unless you
have read "Browser storage is shared" in [DEVELOPER.md](DEVELOPER.md).

## Updating

1. Save a backup file and copy it somewhere safe.
2. Stop Saba, then replace every folder **except `data`**.
3. Start Saba, then reload it on every screen.
