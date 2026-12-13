---
name: hipaa-technical-safeguards
description: HIPAA Security Rule technical safeguards (45 CFR 164.312) turned into design, coding and review rules. Use when designing, building or reviewing any code that stores, reads, sends or logs electronic protected health information (ePHI).
---

# HIPAA technical safeguards for code

The Security Rule's technical safeguards are in 45 CFR 164.312. Under the current rule some implementation specifications are "Required" (R) and others "Addressable" (A). HHS has proposed removing that distinction. AgenticRig treats every one as required: an addressable item is skipped only with a written justification in an ADR that a person approves.

| Citation | Safeguard | What it means in code |
| --- | --- | --- |
| 164.312(a)(1) | Access control | Every route or job that touches ePHI checks the caller's role and the record's ownership. Deny by default. |
| 164.312(a)(2)(i) (R) | Unique user identification | Every action runs as a named user or a named service identity. No shared accounts, no anonymous writes. Carry the identity into audit events. |
| 164.312(a)(2)(ii) (R) | Emergency access procedure | If the change adds a new way to reach ePHI, the design records how access works in an emergency ("break-glass"), who may use it, and how it is audited. |
| 164.312(a)(2)(iii) (A) | Automatic logoff | Sessions and tokens that can reach ePHI expire after inactivity. Make the timeout configurable; never infinite. |
| 164.312(a)(2)(iv) (A) | Encryption and decryption | ePHI at rest uses the platform's encryption (database, disk, object store) with managed keys. Never hand-roll crypto; use AES-GCM via a vetted library. |
| 164.312(b) | Audit controls | Record who accessed which record, when and why (user id, record id, action, purpose, outcome). Never put the PHI itself in the audit event. Keep audit records append-only. |
| 164.312(c)(1) | Integrity | Validate every write; reject partial or malformed updates. Merges, overwrites and deletes of patient records need an explicit rule and a test. |
| 164.312(c)(2) (A) | Mechanism to authenticate ePHI | Where records cross a boundary or are archived, keep a checksum, signature or version so unauthorised change can be detected. |
| 164.312(d) | Person or entity authentication | No endpoint serving ePHI is reachable without authentication. Prefer the organisation's identity provider; MFA for people. |
| 164.312(e)(1) | Transmission security | ePHI only travels over TLS 1.2 or later. No plain `http://`, no disabled certificate checks. |
| 164.312(e)(2)(i) (A) | Integrity controls in transit | TLS covers this for HTTP; for files and queues, sign or checksum messages. |
| 164.312(e)(2)(ii) (A) | Encryption in transit | Encrypt every hop that carries ePHI, including internal service-to-service calls. |

## Minimum necessary (Privacy Rule, 164.502(b) and 164.514(d))
- Read and return only the fields the use case needs. Do not return whole patient objects when an id and a status will do.
- Error messages and validation responses never echo submitted values.

## What the harness enforces mechanically
- **hipaa-phi-in-logs**: blocks log statements that mention patient fields.
- **hipaa-transmission-security**: blocks plain `http://`, `ftp://` and `telnet://` outside localhost and test domains.
- **hipaa-integrity-and-crypto**: blocks disabled certificate checks, deprecated ciphers, MD5/SHA-1 password hashing and old TLS versions.
- **hipaa-identifiers**: blocks SSN-shaped values and realistic record, plan, account and device numbers anywhere.
- **hipaa-contact-details-in-data**: blocks real-looking emails and phone numbers in fixtures and seed data.

Everything else in the table is checked by the reviewer agent and by the human at the gates. The reviewer lists each relevant citation and how the change meets it.
