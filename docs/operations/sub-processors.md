# Sub-processors (NFR-SEC-13)

Review each before use and yearly. Only those the school actually enables process its data.

| Service | Purpose | Data shared | Configured in | Notes |
|---|---|---|---|---|
| Hosting / managed PostgreSQL / object storage (chosen at contract; Pakistan region or school-approved — NFR-SEC-15) | Runs the portal and stores data | All school data (encrypted at rest) | Deployment | Record region and backup location in the agreement |
| WhatsApp Business Platform (Meta Cloud API or a BSP) | Absence, fee, result and notice messages | Guardian WhatsApp number, message text (templates) | Messaging & integrations → WhatsApp | Only guardians who opted in; STOP honoured |
| SMS gateway (Twilio or local gateway) | OTP and fallback messages | Mobile number, message text | Messaging & integrations → SMS | Sender ID approval needed |
| Email (SMTP provider or Postmark) | Receipts, alerts, reset links | Email address, message text | Messaging & integrations → Email | SPF/DKIM/DMARC |
| Push (Expo push service → FCM/APNs) | Mobile notifications | Device token, notification title/body | Messaging & integrations → Push | Tokens removed on sign-out/invalid |
| Payment provider (SBP-licensed aggregator, or Stripe outside Pakistan) | Online fee payments, refunds | Amount, voucher reference, guardian email/mobile for the receipt | Fees → Fee setup → Online payment provider | Card data stays at the provider (hosted checkout) |
| Video provider (BigBlueButton host or Jitsi as a Service) | Online lectures | Participant display name, internal user id, lecture title, recordings | Messaging & integrations → Video | Recordings kept 90 days |
| ClamAV (self-hosted) | Malware scanning | Uploaded file bytes (not stored by the scanner) | Deployment | Runs inside the school's environment |
| Expo / EAS (build service) | Building and publishing mobile apps | App source and configuration only | Mobile build | No school data |

Last reviewed: ____________ by ____________
