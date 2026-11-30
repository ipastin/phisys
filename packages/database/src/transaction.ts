import type { Pool, PoolClient } from 'pg';

export async function setLocalCapabilityRole(
  db: PoolClient,
  capability: 'analytics' | 'sleep_verifier',
): Promise<void> {
  // A cluster can host both namespaces. The policy belongs to this database.
  const result = await db.query<{ role_name: string }>(
    `SELECT roles[1] AS role_name FROM pg_catalog.pg_policies
     WHERE schemaname='health' AND tablename='fact' AND policyname=$1
       AND cardinality(roles)=1`,
    [`person_scope_${capability}`],
  );
  const role = result.rows[0]?.role_name;
  if (role !== `phisys_${capability}` && role !== `myphisys_${capability}`)
    throw new Error(`Expected one provisioned ${capability} role`);
  await db.query("SELECT pg_catalog.set_config('role', $1, true)", [role]);
}

export async function withTransaction<T>(
  pool: Pool,
  run: (db: PoolClient) => Promise<T>,
): Promise<T> {
  const db = await pool.connect();
  let rollbackFailure: Error | undefined;
  try {
    await db.query('BEGIN');
    const result = await run(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch (rollbackError) {
      rollbackFailure =
        rollbackError instanceof Error
          ? rollbackError
          : new Error('Rollback failed', { cause: rollbackError });
    }
    throw error;
  } finally {
    db.release(rollbackFailure);
  }
}
