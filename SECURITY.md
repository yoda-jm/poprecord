# Security

PopRecord is designed for a group of people who trust each other: one shared group password,
names picked from a list, an admin password (or e-mailed admin links) and an API token. Do not
expose it as an open service for strangers.

What it does to protect a deployment:

- secrets are stored hashed (scrypt for passwords, SHA-256 for the token) in `config.json`;
- login attempts are throttled per IP; sessions are HTTP-only cookies;
- a strict Content-Security-Policy, `Permissions-Policy: microphone=(self)`, no referrers;
- upload size limits; media served by id only;
- the Logic Pro test lab is off unless enabled.

To report a vulnerability, please use GitHub's private vulnerability reporting
(Security tab, "Report a vulnerability") rather than a public issue.
