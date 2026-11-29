# smartinn status monitor

Checks smartinn's public endpoints every 5 minutes and reports outages to the status page at
https://status.mysmartinn.com (incident.io HTTP alert source).

- `targets.json`: what is checked.
- `check.mjs`: the checker (Node, no dependencies).
- Secrets: `INCIDENT_ALERT_URL`, `INCIDENT_ALERT_TOKEN`. Without them the job only measures (dry run).

Source of truth: `infra/monitor/` in the main (private) repository; copy changes here.
