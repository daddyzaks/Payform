# Payment Details Collector

A small app that lets people submit their bank details through a link, and gives you a private admin page to view and export them as CSV.

## Run it on your computer
1. Install Node.js (version 18 or newer) from nodejs.org.
2. In this folder, run:
   - Windows (Command Prompt): `set ADMIN_PASSWORD=choose-a-strong-password && node server.js`
   - Mac/Linux/Termux: `ADMIN_PASSWORD=choose-a-strong-password node server.js`
3. Form for your people: http://localhost:3000
4. Your admin page: http://localhost:3000/admin (username `admin`, plus your password)

## Put it online so others can use it
Upload this folder to a Node host such as Render, Railway or Fly.io.
- Start command: `node server.js`
- Environment variables: `ADMIN_PASSWORD` (required), `ADMIN_USER` (optional)
- Use a persistent disk/volume and set `DATA_DIR` to its path. Without one, many hosts erase saved data on restart, so export the CSV regularly.
- Always use the https:// address the host gives you.

## Safety notes
- Pick a strong admin password and never share it.
- Download the CSV, pay everyone, then delete the entries.
- Account numbers are stored unencrypted in `data/submissions.json`, so protect that host account with a strong password.

## Paying everyone with Paystack
1. In the Paystack dashboard, go to Settings, then Preferences, and **turn OFF "Confirm transfers before sending"** (OTP). Bulk transfers do not work while OTP is on. Also check Paystack's current requirements for API transfers on your account.
2. Fund your Paystack balance with at least the total you plan to pay.
3. Copy your **secret key** (Settings, API Keys). Add it to Railway Variables as `PAYSTACK_SECRET_KEY`. Use a *test* key (`sk_test_...`) first, and only switch to the live key when you are ready.
4. (Recommended) In Paystack Settings, set your webhook URL to `https://YOUR-APP.up.railway.app/webhook/paystack` so payment results update automatically.
5. Open `/admin` and follow the numbered steps on the page:
   - Set amounts (one default for everyone, and/or edit individual rows), then **Save amounts**.
   - **Verify accounts**. Paystack returns the real account name for each number. Entries whose name does not match what the person typed are blocked until you click Approve.
   - Check the total, type `PAY`, and click send.
   - Click **Refresh statuses** to see which payments succeeded or failed. Failed entries can be corrected and sent again.

Built-in safety: each payment gets a unique reference that is saved before sending, so clicking twice cannot pay anyone twice. Paid entries cannot be deleted or edited.
Keep your secret key private. Anyone who has it can move money from your Paystack balance.

## Easiest way to set the password locally
Create a text file called `password.txt` in this folder (next to `server.js`) containing only your password. Then run `node server.js`. Optionally add `paystack-key.txt` containing only your Paystack secret key. On Railway, use Variables instead. Never upload these two files to GitHub (the .gitignore already excludes them).
