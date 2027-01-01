-- Step 3 (final): passwords live only in Supabase Auth.
-- Run ONLY after: AUTH_MODE=supabase set in Vercel + redeployed + admin and
-- agent login + forgot-password reset tested live + fresh backup verified.
-- Guard aborts if any CRM user is not linked to a Supabase Auth user.
do $$
declare unlinked int;
begin
  select count(*) into unlinked from public.crm_users where auth_user_id is null;
  if unlinked > 0 then
    raise exception 'ABORT: % user(s) not linked to Supabase Auth. Run migrate-to-supabase-auth first.', unlinked;
  end if;
end $$;

alter table public.crm_users drop column if exists pass_hash;
alter table public.crm_users drop column if exists reset_token_hash;
alter table public.crm_users drop column if exists reset_expires_at;
