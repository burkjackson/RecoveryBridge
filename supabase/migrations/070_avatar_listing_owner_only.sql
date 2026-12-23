-- 070: stop anyone from listing the whole avatars bucket.
--
-- "Anyone can view avatars" was a SELECT policy on storage.objects for every
-- role, so a logged-out visitor could list every file in the bucket, and each
-- file name carries a member's user id. 042 kept it on the belief that public
-- photo URLs need it. They don't: the bucket is public, and public URLs are
-- served without checking RLS.
--
-- Owners still need SELECT on their own files. Uploading with upsert and
-- removing a file through the Storage API both read the row first.

begin;

drop policy if exists "Anyone can view avatars" on storage.objects;
drop policy if exists "avatar owners can select" on storage.objects;

create policy "avatar owners can select" on storage.objects
for select to authenticated
using (
  bucket_id = 'avatars'
  and ((storage.foldername(name))[1] = (select auth.uid())::text
       or name like (select auth.uid())::text || '-%')
);

commit;
