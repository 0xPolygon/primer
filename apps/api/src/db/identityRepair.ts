// Forward repair for databases that ran #193's old migration chain (threads,
// originals, then 0017_agent_identities) before the identity change landed
// beneath it. Their last applied migration is newer than
// 0015_identity_authorizations, so drizzle skips 0015 there. This brings them
// to the same schema and data. Every step is guarded, so it is a no-op on a
// database that took the normal chain. Delete it once no such database remains.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';

/** The fine scopes that existed before the identity change: what an agent
 *  token with no stored scopes could do. */
const PRE_IDENTITY_SCOPES = [
  'documents:read',
  'users:read',
  'documents:write',
  'comments:write',
  'events:write',
  'collaborators:manage',
];

async function hasColumn(sql: postgres.Sql, table: string, column: string): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ${table} AND column_name = ${column}
  `;
  return rows.length > 0;
}

export async function repairIdentitySchema(sql: postgres.Sql, migrationsFolder: string): Promise<void> {
  // Columns added in place to a migration such a database may already have run.
  await sql.unsafe(`
    ALTER TABLE live_connections ADD COLUMN IF NOT EXISTS grant_id uuid;
    CREATE INDEX IF NOT EXISTS live_connections_grant_idx ON live_connections USING btree (grant_id);
    ALTER TABLE live_connections ADD COLUMN IF NOT EXISTS via jsonb;
    ALTER TABLE doc_records ADD COLUMN IF NOT EXISTS updated_via jsonb;
    ALTER TABLE widgets ADD COLUMN IF NOT EXISTS updated_via jsonb;
  `);

  const hadAgents = await hasColumn(sql, 'users', 'kind');
  const missingIdentity = !(await hasColumn(sql, 'oauth_consents', 'label'));
  if (!hadAgents && !missingIdentity) return;

  await sql.begin(async (tx) => {
    if (hadAgents) {
      // Give agent tokens explicit scopes first, so 0015's backfill never
      // widens one to the legacy full set.
      await tx`
        UPDATE api_tokens SET scopes = COALESCE(scopes, ${PRE_IDENTITY_SCOPES}::text[])
        WHERE user_id IN (SELECT id FROM users WHERE kind = 'agent' AND via_user_id IS NOT NULL)
      `;
    }

    if (missingIdentity) {
      const file = readFileSync(join(migrationsFolder, '0015_identity_authorizations.sql'), 'utf8');
      for (const statement of file.split('--> statement-breakpoint')) {
        if (statement.trim()) await tx.unsafe(statement);
      }
    }

    if (hadAgents) {
      // Each agent acting for a person folds into that person: its writes
      // become the person's, recorded as made through an authorization named
      // after the agent.
      await tx.unsafe(`
        CREATE TEMP TABLE agent_fold ON COMMIT DROP AS
        SELECT id AS agent_id, via_user_id AS person_id,
               jsonb_build_object(
                 'principal', via_user_id,
                 'kind', CASE WHEN id LIKE 'agent_oauth_%' THEN 'oauth_grant' ELSE 'api_key' END,
                 'authId', NULL, 'label', display_name, 'agent', NULL, 'ownAct', false
               ) AS via
        FROM users WHERE kind = 'agent' AND via_user_id IS NOT NULL
      `);
      await tx.unsafe(`
        UPDATE documents d SET uploader_id = f.person_id, created_via = COALESCE(d.created_via, f.via)
        FROM agent_fold f WHERE d.uploader_id = f.agent_id;
        UPDATE comments c SET author_id = f.person_id, via = COALESCE(c.via, f.via)
        FROM agent_fold f WHERE c.author_id = f.agent_id;
        UPDATE events e SET author_id = f.person_id, via = COALESCE(e.via, f.via)
        FROM agent_fold f WHERE e.author_id = f.agent_id;
        UPDATE threads t SET resolved_by = f.person_id, resolved_via = COALESCE(t.resolved_via, f.via)
        FROM agent_fold f WHERE t.resolved_by = f.agent_id;
        UPDATE document_collaborators dc SET granted_by = f.person_id, granted_via = COALESCE(dc.granted_via, f.via)
        FROM agent_fold f WHERE dc.granted_by = f.agent_id;
        UPDATE external_shares s SET created_by = f.person_id FROM agent_fold f WHERE s.created_by = f.agent_id;
        UPDATE external_recipients r SET added_by = f.person_id FROM agent_fold f WHERE r.added_by = f.agent_id;
        UPDATE doc_records r SET updated_by = f.person_id, updated_via = COALESCE(r.updated_via, f.via)
        FROM agent_fold f WHERE r.updated_by = f.agent_id;
        UPDATE widgets w SET updated_by = f.person_id, updated_via = COALESCE(w.updated_via, f.via)
        FROM agent_fold f WHERE w.updated_by = f.agent_id;
        UPDATE api_tokens k SET user_id = f.person_id FROM agent_fold f WHERE k.user_id = f.agent_id;
        DELETE FROM document_collaborators dc USING agent_fold f WHERE dc.user_id = f.agent_id;
        DELETE FROM document_collaborators dc USING documents d
          WHERE dc.document_id = d.id AND dc.user_id = d.uploader_id;
        DELETE FROM document_views dv USING agent_fold f WHERE dv.user_id = f.agent_id;
        DELETE FROM live_connections lc USING agent_fold f WHERE lc.user_id = f.agent_id;
        DELETE FROM users u USING agent_fold f WHERE u.id = f.agent_id;
      `);
      await tx.unsafe(`ALTER TABLE users DROP COLUMN via_user_id; ALTER TABLE users DROP COLUMN kind;`);
    }
  });
}
