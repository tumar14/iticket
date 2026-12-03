BEGIN;

-- Descriptive details the owner records when registering a bus.
ALTER TABLE buses
    ADD COLUMN make                text,
    ADD COLUMN model               text,
    ADD COLUMN year_of_manufacture integer CHECK (year_of_manufacture BETWEEN 1950 AND 2100);

-- A bus may now have a hand-drawn seat plan (layout 'custom'), so the width of the drawing is stored instead of
-- being derived from an "A+B" pattern.
ALTER TABLE buses ADD COLUMN layout_columns integer NOT NULL DEFAULT 5 CHECK (layout_columns BETWEEN 1 AND 9);
UPDATE buses b SET layout_columns = LEAST(9, GREATEST(1, COALESCE((SELECT max(layout_col) FROM seats WHERE bus_id = b.id), 5)));
ALTER TABLE buses DROP CONSTRAINT buses_layout_check;
ALTER TABLE buses ADD CONSTRAINT buses_layout_check CHECK (layout = 'custom' OR layout ~ '^[1-4]\+[1-4]$');

-- Photo of the bus, kept apart from buses so lists never load the image bytes.
CREATE TABLE bus_photos (
    bus_id       bigint PRIMARY KEY REFERENCES buses(id) ON DELETE CASCADE,
    content_type text NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
    data         bytea NOT NULL CHECK (octet_length(data) BETWEEN 1 AND 2097152),
    updated_at   timestamptz NOT NULL DEFAULT now()
);

COMMIT;
