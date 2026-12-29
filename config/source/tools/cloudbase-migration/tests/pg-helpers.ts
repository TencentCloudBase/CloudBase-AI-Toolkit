import pg from 'pg';

export const ADMIN_URL = process.env.PG_TEST_URL ?? 'postgres://postgres@127.0.0.1:55432/postgres';

export function dbUrl(name: string): string {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${name}`;
  return u.toString();
}

export async function tryAdmin(connectionString = ADMIN_URL): Promise<pg.Client | null> {
  try {
    const client = new pg.Client({ connectionString });
    await client.connect();
    return client;
  } catch (error) {
    if (process.env.REQUIRE_PG_TESTS === '1') {
      throw new Error('PostgreSQL integration tests failed to connect using PG_TEST_URL', {
        cause: error,
      });
    }
    return null;
  }
}

export async function recreateDatabase(admin: pg.Client, name: string): Promise<void> {
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
}

export async function ensureCloudBaseRoles(admin: pg.Client): Promise<void> {
  for (const role of ['anon', 'authenticated']) {
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
        CREATE ROLE ${role} NOLOGIN;
      END IF;
    END $$`);
  }
}

export const SOURCE_SCHEMA_SQL = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS public;

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('request.jwt.claims', true)::json->>'sub', '')::uuid
$$;

CREATE TYPE public.todo_status AS ENUM ('open', 'done');
CREATE DOMAIN public.email_text AS text CHECK (VALUE ~ '@');

CREATE TABLE auth.users (
  id uuid PRIMARY KEY,
  aud text,
  email text,
  encrypted_password text,
  is_anonymous boolean DEFAULT false,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE auth.identities (
  id uuid PRIMARY KEY,
  user_id uuid REFERENCES auth.users(id),
  provider text,
  provider_id text,
  identity_data jsonb
);

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY,
  display_name text
);

CREATE TABLE public.todos (
  id bigserial PRIMARY KEY,
  title text NOT NULL,
  status public.todo_status NOT NULL DEFAULT 'open',
  owner_id uuid NOT NULL REFERENCES auth.users(id),
  created_by uuid DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT todos_title_nonempty CHECK (title <> '')
);

CREATE UNIQUE INDEX todos_title_owner_idx ON public.todos (owner_id, title);
CREATE INDEX todos_created_idx ON public.todos (created_at);

CREATE VIEW public.todo_titles AS
  SELECT id, title FROM public.todos;

CREATE VIEW public.my_todos AS
  SELECT id, title FROM public.todos WHERE owner_id = auth.uid();

CREATE MATERIALIZED VIEW public.todo_owner_snapshot AS
  SELECT id, owner_id FROM public.todos WHERE owner_id = auth.uid();

CREATE FUNCTION public.add_numbers(a integer, b integer) RETURNS integer
LANGUAGE sql IMMUTABLE AS $$ SELECT a + b $$;

CREATE FUNCTION public.todo_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RETURN NEW;
END $$;

CREATE TRIGGER todos_audit BEFORE INSERT ON public.todos
FOR EACH ROW EXECUTE FUNCTION public.todo_audit();

ALTER TABLE public.todos ENABLE ROW LEVEL SECURITY;
CREATE POLICY todos_owner_all ON public.todos
  FOR ALL TO authenticated
  USING (owner_id = auth.uid())
  WITH CHECK (owner_id = auth.uid());

GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.todos TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.todos_id_seq TO authenticated;
CREATE TABLE public.no_pk_log (
  msg text,
  n integer,
  doubled integer GENERATED ALWAYS AS (n * 2) STORED
);

CREATE TABLE public.identity_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL
);

CREATE PUBLICATION supabase_realtime FOR TABLE public.todos;

INSERT INTO auth.users (id, aud, email, encrypted_password, is_anonymous) VALUES
  ('11111111-1111-1111-1111-111111111111', 'authenticated', 'a@example.com', '$2a$10$abcdefghijklmnopqrstuuuuuuuuuuuuuuuuuuuuuuuuuuuuu', false),
  ('22222222-2222-2222-2222-222222222222', 'authenticated', 'b@example.com', 'plaintext-bad-hash', false),
  ('33333333-3333-3333-3333-333333333333', 'authenticated', 'anon@example.com', '$2a$10$abcdefghijklmnopqrstuuuuuuuuuuuuuuuuuuuuuuuuuuuuu', true);

INSERT INTO auth.identities (id, user_id, provider, provider_id, identity_data) VALUES
  ('44444444-4444-4444-4444-444444444444', '11111111-1111-1111-1111-111111111111', 'email', 'a@example.com', '{"email":"a@example.com"}');

INSERT INTO public.no_pk_log (msg, n) VALUES ('a', 1), ('b', 2), ('c', 3);
INSERT INTO public.identity_items (name) VALUES ('one'), ('two');

INSERT INTO public.todos (title, owner_id, created_at) VALUES
  ('t1', '11111111-1111-1111-1111-111111111111', '2024-01-01T00:00:00Z'),
  ('t2', '11111111-1111-1111-1111-111111111111', '2024-01-02T00:00:00Z'),
  ('t3', '22222222-2222-2222-2222-222222222222', '2024-01-03T00:00:00Z'),
  ('t4', '22222222-2222-2222-2222-222222222222', '2024-01-04T00:00:00Z'),
  ('t5', '11111111-1111-1111-1111-111111111111', '2024-01-05T00:00:00Z');
`;

/** 模拟 CloudBase PG 目标：auth schema 由平台管理，且 auth.users.id 是 varchar(64)。 */
export const TARGET_SCHEMA_SQL = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT current_setting('request.jwt.claims', true)::json->>'sub'
$$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT current_setting('request.jwt.claims', true)::json->>'role'
$$;
CREATE TABLE auth.users (
  id varchar(64) PRIMARY KEY,
  aud text,
  email text,
  encrypted_password text,
  is_anonymous boolean DEFAULT false,
  created_at timestamptz DEFAULT now(),
  confirmed_at timestamptz GENERATED ALWAYS AS (created_at) STORED
);
CREATE TABLE auth.identities (
  id varchar(64) PRIMARY KEY,
  user_id varchar(64),
  provider text,
  provider_id text,
  identity_data jsonb
);
INSERT INTO auth.users (id, aud, email, encrypted_password) VALUES
  ('00000000-0000-0000-0000-000000000000', 'env-test', 'admin@env-test.supabase.internal', NULL);
`;

/** Simulated CloudBase V4 supabase-auth target: auth.uid() returns uuid and auth.users.id is uuid. */
export const TARGET_SUPABASE_AUTH_SCHEMA_SQL = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('request.jwt.claims', true)::json->>'sub', '')::uuid
$$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT current_setting('request.jwt.claims', true)::json->>'role'
$$;
CREATE TABLE auth.users (
  id uuid PRIMARY KEY,
  aud text,
  email text,
  encrypted_password text,
  is_anonymous boolean DEFAULT false,
  created_at timestamptz DEFAULT now(),
  confirmed_at timestamptz GENERATED ALWAYS AS (created_at) STORED
);
CREATE TABLE auth.identities (
  id uuid PRIMARY KEY,
  user_id uuid,
  provider text,
  provider_id text,
  identity_data jsonb
);
INSERT INTO auth.users (id, aud, email, encrypted_password) VALUES
  ('00000000-0000-0000-0000-000000000000', 'env-test', 'admin@env-test.supabase.internal', NULL);
`;
