# Work-Track: Hourly Work Log

A phone-friendly web app. Workers sign in with their name and a PIN, tap the hour, talk (or type) what they did, and submit. Managers see who has reported, who is missing hours, and download everything as a spreadsheet.

It runs on Cloudflare Workers (free plan) and keeps its data in a Cloudflare D1 database.

## Put it on Cloudflare

1. In the Cloudflare dashboard go to **Workers & Pages > Create > Import a repository** and pick this repository.
2. Keep the defaults (deploy command `npx wrangler deploy`) and click **Deploy**.
   The deploy creates the `work-track` database for you and connects it as `DB`.
3. Open the `*.workers.dev` link Cloudflare gives you.

If the deploy says the database is missing an id: create a D1 database named `work-track` in the dashboard (**Storage & Databases > D1**), copy its ID, add `"database_id": "<the id>"` next to `"database_name"` in `wrangler.jsonc`, and deploy again.

## First-time setup (do this right after deploying)

1. Open the app and tap **Manager view**.
2. Choose a manager PIN (6 to 12 digits). The first person to do this owns the manager view, so do it straight away. You can change it later under **Settings > Change manager PIN**, but a forgotten PIN cannot be recovered.
3. In **Workers**, add each worker with a 4 to 8 digit PIN and tell them their PIN.
4. In **Settings**, check the work day. The default is 8 AM to 5 PM with lunch at 12, US Central Time.
5. Send workers the link and have them add it to their home screen.

## Day to day

- **Workers**: tapping an hour asks whether to report the full hour or every 15 minutes. Hours still needed show in amber. "Tap to talk" appears where the phone's browser supports it (Chrome on Android); otherwise they use the microphone key on the keyboard.
- **Clock in / out**: workers tap Clock in when they start and Clock out when they finish. They can clock in more than once a day (for example around a break).
- **Hourly reminder**: each worker can tick "Remind me every hour while I am clocked in". Their phone then gets a notification at the start of every hour until they clock out. On iPhone this only works after adding the app to the Home Screen and opening it from that icon. A shift that is never clocked out stops reminding at midnight and shows as "no clock out".
- **Reports tab**: every worker's reports and missing hours for any day.
- **Export tab**: download the reports, or the clock in / out times with hours worked, as a CSV for any date range. It opens in Google Sheets or Excel, and can be handed to Claude or ChatGPT to write up the logs.

## Optional: copy every report into a Google Sheet as it arrives

1. Create a Google Sheet, then **Extensions > Apps Script**, and replace the code with:

   ```js
   function doPost(e) {
     var d = JSON.parse(e.postData.contents);
     var text = String(d.report || '');
     if (/^[=+\-@]/.test(text)) text = "'" + text;
     var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
     if (sheet.getLastRow() === 0) sheet.appendRow(['Submitted at', 'Date', 'Time block', 'Worker', 'Report']);
     sheet.appendRow([String(d.submittedAt), String(d.date), String(d.block), String(d.worker), text]);
     return ContentService.createTextOutput('ok');
   }
   ```

2. **Deploy > New deployment > Web app**, with "Execute as: Me" and "Who has access: Anyone". Copy the web app link (it ends in `/exec`).
3. Paste that link into **Settings > Google Sheet link** in the app's manager view and save.

Treat that link as a secret: anyone who has it can add rows to the sheet.

## Notes

- PINs are stored hashed. Five wrong PINs lock that name for 10 minutes.
- Removing a worker keeps their past reports.
- Reminders are phone notifications sent by an hourly schedule (the `crons` line in `wrangler.jsonc`). They follow each phone's notification sound settings; they are not a loud alarm.
- To run locally: `npm install`, then `npm run dev`.
