-- Clear store logo values that the app would refuse today.
--
-- backend/src/lib/storeLogo.ts only accepts, for every store write path:
--   * logo_url: an http(s) link (no spaces, quotes, angle brackets, backticks or backslashes,
--     at most 2048 characters) or an uploaded image as data:image/(png|jpeg|jpg|webp|gif);base64
--   * logo_base64: only that image data URL
-- Before that check existed, PATCH /api/stores and POST /api/import/local-storage saved any text,
-- so a store can still hold javascript:, other data: types or markup that ends up in receipts
-- and printed HTML. Those values are set to null here (the store simply shows no logo, and the
-- owner can set it again in Pengaturan). Valid links and uploaded images are left as they are.
--
-- Safe to re-run: the second run finds nothing left to clear.

update public.stores
set logo_url = null,
    updated_at = now()
where logo_url is not null
  and btrim(logo_url) <> ''
  and not (
    btrim(logo_url) ~ '^data:image/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$'
    or (
      length(btrim(logo_url)) <= 2048
      and btrim(logo_url) ~* '^https?://[^/?#[:space:]]+'
      and btrim(logo_url) !~ '[[:space:]"''<>`\\]'
    )
  );

update public.stores
set logo_base64 = null,
    updated_at = now()
where logo_base64 is not null
  and btrim(logo_base64) <> ''
  and btrim(logo_base64) !~ '^data:image/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$';
