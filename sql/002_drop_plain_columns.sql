-- Step 2: drop plain-text password/OTP columns for good.
-- Run ONLY after: backup verified + new code deployed + hashed/Supabase login
-- tested live for admin AND agent. The guard below aborts (no drop) if any
-- user would be left with no way to sign in.
do $$
declare stranded int;
begin
  select count(*) into stranded from public.crm_users
  where pass_hash is null and auth_user_id is null;
  if stranded > 0 then
    raise exception 'ABORT: % user(s) have neither pass_hash nor auth_user_id. Run hash/migrate scripts first.', stranded;
  end if;
end $$;

alter table public.crm_users drop column if exists pass;
alter table public.crm_users drop column if exists otp;
alter table public.crm_users drop column if exists otp_expires;
