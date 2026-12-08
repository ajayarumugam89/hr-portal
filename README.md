# HR Portal demo app

Node app (no dependencies) that serves the Acme People Hub page, a control panel, and a `/health` endpoint.
A built-in monitor probes `/health` on the app's public URL every 2 s and posts critical/clear events to ServiceNow Event Management.
A watcher restores the app once ServiceNow reports the HR Portal CI as up again after an outage.

## Run locally
    ADMIN_TOKEN=demo node server.js          # dry-run: events are logged, not sent
    open http://localhost:3000  and  http://localhost:3000/control.html

To send real events, also set SN_INSTANCE, SN_USER, SN_PASSWORD (see .env.example).

## Deploy to Render
1. Push this folder to a GitHub repo (the repo root should contain server.js and render.yaml).
2. Render dashboard: New > Blueprint (or Web Service), pick the repo. Free plan is fine.
3. Set the secret env vars: SN_USER, SN_PASSWORD, ADMIN_TOKEN. (SN_INSTANCE and EVENT_NODE are in render.yaml.)
4. After the deploy, open https://<service>.onrender.com and /control.html.
5. Free services sleep after ~15 min idle. Open the portal a few minutes before the demo so it is awake, or use a paid plan.

## Demo flow
- Control panel > Turn OFF: /health returns 503, the monitor raises a critical event, ServiceNow creates the alert and the P1 incident.
- Voice agent starts remediation: ServiceNow sets the CI back to Operational and resolves the incident; the watcher sees "up" and turns the portal green.
- Reset demo: restores the app and calls ServiceNow /reset.

## Security
- SN_USER/SN_PASSWORD and ADMIN_TOKEN live only in Render env vars or a local .env (git-ignored).
- The demo uses the admin user for now. Replace it with a dedicated least-privilege integration user before sharing the repo or the URL.
