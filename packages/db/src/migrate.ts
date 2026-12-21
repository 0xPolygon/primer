import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

export async function migrateDatabase({
  url,
  migrationsFolder,
}: {
  url: string;
  migrationsFolder: string;
}): Promise<void> {
  const migrationClient = postgres(url, { max: 1 });
  const db = drizzle(migrationClient);

  await migrate(db, { migrationsFolder });
  await migrationClient.end();
}
