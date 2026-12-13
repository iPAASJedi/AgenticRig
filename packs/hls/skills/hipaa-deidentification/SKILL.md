---
name: hipaa-deidentification
description: HIPAA Safe Harbor de-identification (45 CFR 164.514(b)(2)) and synthetic test data rules. Use when writing fixtures, seed data, test cases, analytics extracts, or any code that exports or anonymises patient data.
---

# De-identification and synthetic data

## Safe Harbor: the 18 identifiers
Data counts as de-identified under Safe Harbor only when all of these are removed for the individual and their relatives, employers and household members (45 CFR 164.514(b)(2)(i)(A)-(R)):

1. Names
2. Geographic subdivisions smaller than a state (street address, city, county, precinct, ZIP code). The first three ZIP digits may stay only if that area has more than 20,000 people; otherwise use `000`.
3. All elements of dates (except year) directly related to the individual: birth, admission, discharge, death. Ages over 89, and any date element that reveals such an age, are grouped as "90 or older".
4. Telephone numbers
5. Fax numbers
6. Email addresses
7. Social Security numbers
8. Medical record numbers
9. Health plan beneficiary numbers
10. Account numbers
11. Certificate and license numbers
12. Vehicle identifiers and serial numbers, including license plates
13. Device identifiers and serial numbers
14. Web URLs
15. IP addresses
16. Biometric identifiers, including finger and voice prints
17. Full-face photographs and comparable images
18. Any other unique identifying number, characteristic or code

In addition, the organisation must have no actual knowledge that the remaining information could identify the person (164.514(b)(2)(ii)). The alternative route is Expert Determination (164.514(b)(1)), which needs a qualified statistician and is outside what an agent can decide.

## Rules for agents
- Tests, fixtures and seed data are **synthetic**, never de-identified real data. Generate them (for example with Synthea) or write obviously fictional values.
- Synthetic conventions the harness recognises:
  - ids: `SYN-000123` or `TEST-000123`
  - emails: `@example.com`, `@example.org`, or a `.test` domain
  - phone numbers: the `555` exchange (`312-555-0101`)
  - SSN-shaped values: don't use them at all
- Never copy rows from a production database, export or support ticket into the repository, even "just for a test". Folders such as `real-data/`, `phi/` and `prod-extracts/`, and HL7, X12 and DICOM files, are protected; agents cannot read or write them.
- Code that produces an extract or analytics feed implements de-identification as a tested function: one test per identifier category it removes, plus tests for the ZIP-3 and age-over-89 rules.
- If you are unsure whether a value is real, treat it as real and replace it.
