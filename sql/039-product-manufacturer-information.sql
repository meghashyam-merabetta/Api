-- Additive product-details fields. Apply separately after review; no data backfill.
-- Historical manufacturer_part_number values remain unchanged.
ALTER TABLE public.product_details
  ADD COLUMN IF NOT EXISTS manufacturer_licence_no VARCHAR(100),
  ADD COLUMN IF NOT EXISTS marketed_by_licence_no VARCHAR(100),
  ADD COLUMN IF NOT EXISTS packer_name VARCHAR(255),
  ADD COLUMN IF NOT EXISTS packer_gst_no VARCHAR(100);
