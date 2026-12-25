# Privacy Policy

Effective date: 2026-12-25

ELY Agent is open-source software (MIT Licence). The developer does not operate servers for this app and has no user account system. We do not receive, collect, or have access to your sessions, files, or code. The app contains no advertising, no tracking, and no analytics SDKs.

## Data stored on your device

ELY Agent for iPhone and iPad stores the following locally on your device:

- Connection details (your hub URL and device token, or your Tailscale sign-in state)
- App settings
- Unsent message drafts

Deleting the app removes this local data from your device. Session transcripts and project files live on your own computer; the mobile app only reads and displays them while connected.

## Photos and notifications

- **Photos:** The app only reads images you explicitly pick through the system photo picker and sends them directly to your own computer.
- **Notifications:** Notifications are generated locally on your device while the app is running. There is no remote push notification service.

## Third-party services you choose

- **Cloudflare Worker:** If you connect through Cloudflare, traffic is relayed through the Worker running on your own Cloudflare account. The Worker does not store conversations. Use of Cloudflare is governed by Cloudflare's privacy policy.
- **Tailscale:** If you connect through Tailscale, sign-in takes place on Tailscale's web page. Tailscale receives your Tailscale account, device name, network address, and connection information. The official Tailscale library embedded in this app also sends runtime diagnostic logs to Tailscale. Use of Tailscale is governed by the [Tailscale Privacy Policy](https://tailscale.com/privacy-policy). The developer of ELY Agent does not receive this data.
- **Model providers:** Coding agents run on your own computer and send prompts and context to the model providers you choose. Those transmissions are governed by the respective providers' privacy policies.

## Deleting your data

- **Local app data:** Delete the ELY Agent app from your device.
- **Device access:** Revoke the device from your hub pairing page or from the Tailscale admin console.
- **Sessions:** Delete sessions from the Ely desktop app on your computer.

## Children's privacy

ELY Agent is not directed to children under 13.

## Changes to this policy

Updates to this policy are published on this page, with full revision history available on GitHub.

## Contact

For questions or requests, open an issue at <https://github.com/ELY-Open-Source/ELYAgent/issues>. Issues are public—do not post tokens, keys, or other secrets.
