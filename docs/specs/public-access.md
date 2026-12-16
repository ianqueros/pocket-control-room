# Pocket public access

The owner can use Pocket on their phone without a VPN. [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel) is included on the free Personal plan. Relays carry encrypted traffic. TLS ends on the workstation. No Cloudflare or VPS.

## Two entries, one hostname

- Private: `https://pocket.example.com:8443/` via Serve to `127.0.0.1:18476`. Keep the existing owner check and the separate host-token report route. Only the private entry permits passkey registration and fallback password login.
- Public: `https://pocket.example.com/` via Funnel on 443 to `127.0.0.1:18477`. Serve only the sign-in shell, its assets and authentication exchanges before login. Return 404 for enrollment, password login and reports, even with a session. After login, allow all pages, including tasks and Agents. Keep the separate Agents bearer key, intent checks and sudo prompt checks. The owner accepts the risk of public Agents access and sudo entry.

The listener sets the zone. Discard client zone and identity headers on public requests. Derive the owner only from a valid public session. Keep internal APIs, database and service sockets private. Rate-limit authentication, retain the content security policy and never log cookies, credentials or request bodies.

## Sign in and revoke

Enroll once through the private entry. Accept synced passkeys without hardware attestation. Require WebAuthn user verification for every registration and sign-in. Use the exact hostname as RP ID and check the full expected origin, including the private port. Challenges are short-lived and single-use.

Use random opaque access and refresh cookies with Secure, HttpOnly, SameSite=Strict and no Domain. Cookies span ports: bind sessions to their zone. Store only token hashes. Rotate on refresh, detect reuse and revoke the session on replay. Check revocation on every request. After seven days from login, require a new login. The workstation operator can list sessions and revoke one or all without a browser.

## Release boundary

Deploy only with the owner present. Enroll privately first. Check that 443 is unused, HTTPS and MagicDNS are enabled and the workstation has the `funnel` node attribute. Never publish port 8443 or the private listener. Test over cellular with the VPN off, including rejected private routes, login, Agents and revocation. To roll back, turn off only the 443 Funnel and revoke public sessions. Verify Serve and host reports still work.
