# Data classification (NFR-SEC-11, National CERT tiers)

| Tier | Meaning | Handling |
|---|---|---|
| **Public** | Intended for anyone | School name, logo, public admission form fields, published notices marked public |
| **Internal** | School staff and authorised users | Timetables, class/section structure, staff directory (name, designation), calendar, diary entries, planners |
| **Confidential** | Only the people with a recorded relationship (guardian ↔ child, teacher ↔ section, finance staff) | Student profile, attendance, results, progress reports, fee vouchers/payments/receipts, salaries and payslips, messages, meetings, lecture attendance, guardian contact details, uploaded documents, notification log, audit log |
| **Restricted** | Separate permission; encrypted field by field; masked by default; every view audited | B-form numbers, CNIC numbers, medical notes, identity document copies, staff bank account numbers / IBANs, MFA secrets, payment and messaging provider credentials, encryption/backup keys |

Controls by tier:

| Control | Internal | Confidential | Restricted |
|---|---|---|---|
| Tenant isolation (RLS) | ✔ | ✔ | ✔ |
| Record-level scope (own / linked / assigned) | — | ✔ | ✔ |
| Encrypted at rest (database / backups / storage) | ✔ | ✔ | ✔ |
| Application-level field encryption (AES-256-GCM, key versioned) | — | — | ✔ |
| Masked in lists and exports unless permitted | — | — | ✔ |
| Access audited | changes | changes + exports | every view |
| Retention | 8.5 schedule | 8.5 schedule | 1 year after the student leaves (identity docs, medical) |

Restricted permission: `students.restricted` (school admin by default). Exports through
**Data retention → Export a student's data** include Restricted values only for holders of that permission.
