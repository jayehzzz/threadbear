---
name: Email watcher
icon: ✉️
description: New emails wake the threads waiting on them, reach the threads they're about, or wait for you on a twice-daily list.
by: Mike
when: Within seconds of an email
color: #3f63c4
feature: mailWatch
runsFrom: Email
---

## About

Loads of my threads end up waiting on an email: a reply from someone, an
approval, a delivery, a code. Before this, I'd have to spot the email myself,
find the thread and go tell it.

Now Threadbear looks at my new emails as they arrive and wakes the thread
that was waiting, or passes the email to the thread it's about. Anything else
that looks like it needs me goes on a short list twice a day, and newsletters,
receipts, CI build alerts and other notifications are left alone.

## What it sets up

- Feature: Turns on the mailWatch runner watcher (looks within seconds of new mail, or every few minutes)
- Folder: Local folder for your mail script (reads passwords from macOS Keychain, never plain text)
- Reads: Sender, subject and first 1,500 characters of new emails to match waiting threads
- Safe: A thread an email reaches asks you before it sends anything, until you write there; never replies to or deletes emails by itself; switch off to stop watching at once

## Example

Title: Your emails, 4 pm

3 emails that look like they need you:

- **Sam Lee**, "Contract changes": wants a yes on the new dates by Monday. *Suggest:* reply that Monday works.
- **Landlord**, "Inspection": asks which morning next week suits.
- **GitHub**, "Your token expires in 7 days": renew it, or the release job stops.

Since the last list: woke "Wait for the refund" (the refund came), and kept an email for "Book the venue".

Card: 3 emails to look at
Options: Reply to Sam | Done

## Example 2

Title: Wait for the refund

The refund email from the airline came in at 11:42, so this thread woke up.

They've refunded $412.50 to the card ending 0042, and say it takes 5 to 7 working days to show. I've noted the date and I'll check the statement next Friday.

Card: Refund confirmed, $412.50
Options: Thanks | Check sooner

## Setting it up

The runner holds no mail login. It runs a command of the user's that prints
their new emails, so this setup is mostly making that command.

1. Ask the user where their email is (Gmail, iCloud, Fastmail, a work account,
   or a Connectors gateway if they run PlugBear) and how often to look (default
   every 5 minutes), and whether they want the twice-daily list and at what
   times (default 9:00 and 16:00).
2. Write the command in `scripts/` inside this folder, with nothing else in
   it (Threadbear keeps threads that aren't on Full access from changing
   anything in a mail script's folder). Make `scripts/` yourself: if it's
   already there with anything in it, hidden files included, stop and ask
   the user, as something else put it there. The command is a small script that prints a JSON list of
   new emails, each with `id`, `from`, `subject` and the start of its `text`
   (and optionally `date`, `url`, `account`). It gets `THREADBEAR_MAIL_STATE`,
   a file where it keeps its place. For IMAP, read the password from the macOS
   Keychain (`security find-generic-password -w`) and have the user add it
   there themselves (an app password for Gmail and iCloud); never put a
   password in the script or a file. Run it once and show the user what it
   prints.
3. Write a doorbell too, so emails arrive within seconds rather than at the
   next look: a script that keeps running and prints a line whenever new mail
   may have come in, and ends when its stdin closes. For IMAP: log in the same
   way, `SELECT INBOX`, `IDLE`, print a line on each `EXISTS`, and start `IDLE`
   again every 25 minutes. For a Connectors gateway: call `wait_for_mail` for
   each Gmail in a loop, passing back the `historyId` each answer gives, and
   print a line when `newMail` is true. Run it, have the user send themselves
   an email, and check a line comes out within a few seconds. If their mail
   can't do either, skip this step: the watcher still looks every few minutes.
4. Put the settings under `mailWatch` in the runner's `runner.json` (in its
   data folder), merging into any existing `mailWatch` object: `command` (the
   script's full path), `watchCommand` (the doorbell's, if there is one), `enabled: true` once the user has confirmed their setup
   (unless they asked to leave it paused), and `everyMinutes`, `digestAt` if
   they changed them. Leave `decisions` out, so it never acts on an email by
   itself; tell the user it can, if they name files of standing decisions.
5. Tell them it's on, and that the sender, subject and first 1,500 characters
   of each new email go to a small model to be sorted.
