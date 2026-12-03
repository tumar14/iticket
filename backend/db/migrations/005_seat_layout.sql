BEGIN;

-- layout is "seats left of the aisle + seats right of it" per row. qr_token identifies the bus itself (the door code);
-- it never carries a fare, like the per-seat tokens.
ALTER TABLE buses
    ADD COLUMN layout   text NOT NULL DEFAULT '2+2' CHECK (layout ~ '^[1-4]\+[1-4]$'),
    ADD COLUMN qr_token text;
UPDATE buses SET qr_token = replace(gen_random_uuid()::text, '-', '');
ALTER TABLE buses ALTER COLUMN qr_token SET NOT NULL;
-- Buses created by any route (API, scripts, SQL) always get a token; the API sets its own from the OS random source.
ALTER TABLE buses ALTER COLUMN qr_token SET DEFAULT replace(gen_random_uuid()::text, '-', '');
ALTER TABLE buses ADD CONSTRAINT buses_qr_token_key UNIQUE (qr_token);

-- Existing buses get the 2+2 layout: columns 1,2 | aisle at 3 | 4,5.
UPDATE seats SET layout_row = (seat_number - 1) / 4 + 1,
                 layout_col = CASE (seat_number - 1) % 4 WHEN 0 THEN 1 WHEN 1 THEN 2 WHEN 2 THEN 4 ELSE 5 END
 WHERE layout_row IS NULL;

COMMIT;
