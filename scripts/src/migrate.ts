/**
 * Idempotent migration script — run before seeding after schema changes.
 * Safe to run multiple times; uses IF NOT EXISTS / IF EXISTS guards.
 */
import { pool } from "@workspace/db/admin";

async function migrate() {
  const client = await pool.connect();

  try {
    console.log("Running migrations...");

    await client.query(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS governorate text,
        ADD COLUMN IF NOT EXISTS district text,
        ADD COLUMN IF NOT EXISTS phone text
    `);

    // Extend post_status enum with moderation states
    await client.query(`ALTER TYPE post_status ADD VALUE IF NOT EXISTS 'hidden'`);
    await client.query(`ALTER TYPE post_status ADD VALUE IF NOT EXISTS 'resolved'`);

    await client.query("ALTER TYPE post_status ADD VALUE IF NOT EXISTS 'draft'");
    await client.query("ALTER TYPE post_status ADD VALUE IF NOT EXISTS 'frozen'");
    await client.query(`
      BEGIN;
      ALTER TABLE posts ADD COLUMN IF NOT EXISTS public_contact_method text,
                        ADD COLUMN IF NOT EXISTS public_contact_info text;
      UPDATE posts SET status = 'draft' WHERE status = 'pending' AND user_id IS NULL;
      COMMIT;
    `);

    // Add NGO operational status column
    await client.query(`
      ALTER TABLE ngos ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active'
    `);

    await client.query(`
      BEGIN;
      ALTER TABLE ngos ADD COLUMN IF NOT EXISTS referral_approved_at timestamptz;
      CREATE TABLE IF NOT EXISTS contact_access_log (
        id serial PRIMARY KEY,
        viewer_user_id integer NOT NULL,
        ngo_id integer NOT NULL,
        post_id integer NOT NULL,
        accessed_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE contact_access_log ENABLE ROW LEVEL SECURITY;
      COMMIT;
    `);

    await client.query("BEGIN");
    await client.query("ALTER TABLE posts ADD COLUMN IF NOT EXISTS hidden_by_admin boolean NOT NULL DEFAULT false");
    const rehidden = await client.query<{ target_id: number }>(`
      WITH latest AS (
        SELECT DISTINCT ON (target_id) target_id, action
        FROM admin_actions
        WHERE target_type = 'post' AND (action LIKE 'status:%' OR action LIKE 'review:%')
          AND note IS DISTINCT FROM 'release-a:retire-individual-offers'
        ORDER BY target_id, created_at DESC, id DESC
      ), candidates AS (
        SELECT p.id, p.status AS previous_status
        FROM posts p JOIN latest ON latest.target_id = p.id
        WHERE latest.action = 'status:hidden' AND NOT p.hidden_by_admin
      ), held AS (
        UPDATE posts p SET hidden_by_admin = true,
          status = CASE WHEN c.previous_status = 'active' THEN 'hidden'::post_status ELSE p.status END,
          updated_at = greatest(clock_timestamp(), p.updated_at + interval '1 millisecond')
        FROM candidates c WHERE p.id = c.id
        RETURNING p.id, c.previous_status
      )
      INSERT INTO admin_actions (target_type, target_id, action, note)
      SELECT 'post', id, 'status:hidden', 'migration:admin-hidden-backfill'
      FROM held WHERE previous_status = 'active'
      RETURNING target_id
    `);
    await client.query("COMMIT");
    if (rehidden.rows.length) console.log("Re-hidden post IDs:", rehidden.rows.map(row => row.target_id).join(", "));
    console.log("Migrations complete.");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

migrate().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
