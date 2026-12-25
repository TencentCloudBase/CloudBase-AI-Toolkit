CREATE TABLE public.migration_probe_items (
  id bigserial PRIMARY KEY,
  owner_id uuid NOT NULL,
  title text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.migration_probe_items ENABLE ROW LEVEL SECURITY;

CREATE POLICY migration_probe_owner_access
  ON public.migration_probe_items
  FOR ALL
  TO authenticated
  USING ((SELECT auth.uid()) = owner_id)
  WITH CHECK ((SELECT auth.uid()) = owner_id);

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.migration_probe_items
  TO authenticated;
GRANT USAGE, SELECT
  ON SEQUENCE public.migration_probe_items_id_seq
  TO authenticated;

INSERT INTO public.migration_probe_items (owner_id, title)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'first fixture row'),
  ('22222222-2222-2222-2222-222222222222', 'second fixture row');
