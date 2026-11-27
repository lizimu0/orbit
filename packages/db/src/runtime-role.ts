import pg from 'pg';

interface DatabaseIdentity {
  name: string;
  database: string;
}

interface RuntimeRole {
  can_login: boolean;
  elevated: boolean;
}

/** Use the application URL to provision or grant access to a separate runtime login. */
export async function prepareRuntimeRole(admin: pg.Client, url: string): Promise<void> {
  const runtime = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  const { user, database, password } = runtime;
  if (!user || !database || typeof password !== 'string' || !password) {
    throw new Error('RUNTIME_DATABASE_URL must contain a user, database, and password');
  }

  const { rows } = await admin.query<DatabaseIdentity>(
    'SELECT current_user AS name, current_database() AS database',
  );
  const identity = rows[0];
  if (!identity || identity.name === user || identity.database !== database) {
    throw new Error('The migration and runtime URLs must use distinct roles in the same database');
  }

  const role = pg.escapeIdentifier(user);
  const result = await admin.query<RuntimeRole>(
    `SELECT rolcanlogin AS can_login,
            (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication) AS elevated
       FROM pg_roles WHERE rolname = $1`,
    [user],
  );
  const existing = result.rows[0];
  if (!existing) {
    await admin.query(
      `CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION
       PASSWORD ${pg.escapeLiteral(password)}`,
    );
  } else if (!existing.can_login || existing.elevated) {
    throw new Error('The runtime role must be a login without administrative privileges');
  }

  await admin.query(`
    GRANT CONNECT ON DATABASE ${pg.escapeIdentifier(database)} TO ${role};
    GRANT USAGE ON SCHEMA public, app TO ${role};
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role};
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role};
  `);

  // 运行时角色不应看到迁移历史。
  //
  // ⚠️ 这张表只在「用 prisma migrate 管理 schema」时才存在。
  //    开发环境常用 `prisma db push`（不创建迁移表），
  //    直接 REVOKE 会报 `relation "_prisma_migrations" does not exist`
  //    并让整个 apply-sql 回滚。
  //
  // 所以先判断存在性再 REVOKE —— 缺失不是错误，只是这个部署方式没有迁移表。
  const migrationsTable = await admin.query<{ exists: boolean }>(
    `SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS exists`,
  );
  if (migrationsTable.rows[0]?.exists) {
    await admin.query(`REVOKE ALL ON TABLE public._prisma_migrations FROM ${role}`);
  }
}

export async function verifyRuntimeRole(url: string): Promise<void> {
  const runtime = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  try {
    await runtime.connect();
    const { rows } = await runtime.query<{ isolated: boolean }>(
      "SELECT row_security_active('public.projects') AS isolated",
    );
    if (rows[0]?.isolated !== true) {
      throw new Error('Row-level security must be active for the runtime role');
    }
  } finally {
    await runtime.end();
  }
}
