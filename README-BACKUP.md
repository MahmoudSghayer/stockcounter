# StockCounter: clean public backup

This is a clean public backup of StockCounter. Sensitive values were replaced with placeholders:

- the owner's business number is `XXXXXXXXX`
- the counters' names in the printable template are `סופר 1` ... `סופר 4`
- the dev admin password comes from the `DEV_ADMIN_PASSWORD` environment variable (`apps/server/scripts/seed-dev.ts`)

No database, backups, certificates, keys or `.env` files are included. See `README.md` for the project itself.
