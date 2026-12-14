---
name: secure-coding
description: Secure coding rules for application changes (OWASP Top 10 and ASVS) - input validation, injection, authorisation, secrets, error handling, logging without personal data, dependencies, crypto. Use when designing, writing or reviewing code that handles input, data, identity or external calls.
---

# Secure coding

| Area | Do | Never |
| --- | --- | --- |
| Input | Validate every external input at the boundary with a schema (type, length, format, range); reject, do not repair | Trust client-supplied ids, roles or prices |
| Injection | Parameterised queries; safe APIs for shell and file paths; encode output for its context (HTML, URL, JSON) | Build SQL, shell commands, HTML or paths by string concatenation |
| Access control | Check authorisation on the server for every request, per record ("can this caller see this patient?"); deny by default | Rely on hidden fields, UI state or obscure URLs |
| Secrets | Read from configuration or a secret manager; name them by key in docs | Hard-code keys, tokens or passwords; commit `.env` files; log them |
| Errors | Return a generic error with a code to callers; log the detail server-side with a request id | Return stack traces, SQL, internal paths or submitted values |
| Logging | Log events, outcomes and request ids | Log personal or health data, tokens, full payloads or headers |
| Data | Collect the minimum; encrypt in transit (TLS 1.2+) and at rest where data is sensitive; respect retention | Keep data "just in case"; use `http://` for anything sensitive |
| Dependencies | Use the repository's existing libraries; pin versions; add a new one only with a reason the design records | Pull packages for trivial helpers |
| Crypto | Use the platform's vetted libraries (AES-GCM, SHA-256, bcrypt/argon2 for passwords) | Write your own; use MD5 or SHA-1 for security; disable certificate checks |
| Server-side requests | Allow-list destination hosts; set timeouts | Fetch URLs supplied by users without checks (SSRF) |
| Files | Fix the base directory; reject `..`, absolute paths and unexpected types | Use user input as a path directly |
| Concurrency | Make writes idempotent; guard check-then-act sequences | Assume one request at a time |

When a rule cannot be met, do not work around it silently: record it in the design or the summary as a risk for the reviewer.
