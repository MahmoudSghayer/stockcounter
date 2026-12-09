-- Hand-written integrity rules Prisma cannot express in schema.prisma.
-- If a later `prisma migrate dev` generates a RedefineTables migration for one of these
-- tables (DROP TABLE + CREATE), it silently drops the objects below: always use
-- `--create-only` for table-changing migrations and re-append the affected statements.

-- 1) AuditEvent is append-only. SQLite aborts every UPDATE and DELETE, whatever the caller.
CREATE TRIGGER "AuditEvent_block_update"
BEFORE UPDATE ON "AuditEvent"
BEGIN
    SELECT RAISE(ABORT, 'AuditEvent is append-only: UPDATE is not allowed');
END;

CREATE TRIGGER "AuditEvent_block_delete"
BEFORE DELETE ON "AuditEvent"
BEGIN
    SELECT RAISE(ABORT, 'AuditEvent is append-only: DELETE is not allowed');
END;

-- 2) Only one ACTIVE inventory session at a time (partial unique index).
CREATE UNIQUE INDEX "CountSession_single_active" ON "CountSession"("status") WHERE "status" = 'ACTIVE';
