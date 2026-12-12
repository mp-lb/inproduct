# InProduct 👑

## Why it exists

Every product I build ends up needing the same back-office pieces: somewhere to keep files, a way to run one-off fixes on production data, and soon feature flags, audit logs and notifications. Hosted services offer these, but then my data and workflows live in someone else's app, behind someone else's API key.

InProduct is the set of building blocks I put inside the app instead. Each one is a package that runs in my own backend, against my own database and storage.

## What it does

- Object storage with memory, disk or MongoDB adapters
- A file library on S3 with verified uploads, quotas, holds and an audit trail
- MongoDB data jobs with a shared admin panel and CLI
- No hosted service and no API key

## Where it's at

Early. Storage, the file library and data jobs are published on npm. Feature flags, audit logs, AI observability, notifications and prompts are planned.
