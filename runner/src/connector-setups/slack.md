Set up Slack for my agents.

(From Threadbear: the user clicked Set up with an agent beside Slack in Settings > Connectors. Slack only lets agents in through an app a workspace makes for itself, so help them make one and connect it. They may never have made a Slack app: keep each step to what they click, in plain words, one step at a time.)

1. Open this link in their browser: `open '<link>'` on a Mac, or your browser tools. If you can't, give it to them as a link titled "Create the Slack app". It opens Slack's Create an app page with everything filled in:
   {{createLink}}
   They sign in to Slack if asked, pick their workspace, click Next, then Create and Install. Slack opens a tab asking to allow Threadbear in their workspace: they click Allow. It asks for public channels only (no private channels or DMs) and sends Slack's sign-in back to {{redirect}}. If Slack says their workspace needs an admin to approve new apps, tell them who to ask and stop there.
2. Slack then says "Threadbear is ready!". They click Go to App Settings, which opens the app's Basic Information page. Under App Credentials are its Client ID and Client Secret (Show reveals the secret). Ask for the secret with ask_secret ("Slack Client Secret"), saying where to find it. The Client ID isn't secret: read it off the page with your browser tools if you can, or ask for it on an ask_secret card too ("Slack Client ID"). Never read, print, echo or copy the secret.
3. Save them with the two files ask_secret gave you:
   tb rpc connectors.saveClient '{"id":"{{id}}","clientIdFile":"<Client ID file>","secretFile":"<Client Secret file>"}'
   (with "clientId":"<the ID>" in place of clientIdFile if you read it off the page). Threadbear keeps them privately and adds Slack. If tb says this needs the user's OK, ask them to switch this thread to Auto or Full access, then run it again. If it says an answer has gone or doesn't look right, ask for that one again.
4. Ask them to click Connect beside Slack in Settings > Connectors, then Allow on Slack's page (a second Allow: this one is Threadbear signing in). Then check:
   tb rpc connectors.serviceStatus '{"id":"{{id}}"}'
   "connected" means it worked. "signed_out" means they haven't clicked Allow yet or it failed: say what the message says, if there is one.
5. Tell them it's done: new threads can read and search their public channels and save drafts for them to send. Sending or scheduling a message asks them first.
