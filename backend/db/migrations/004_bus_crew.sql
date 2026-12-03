BEGIN;

-- The usual crew for a bus. A conductor assigned to a bus is the only conductor who may start trips on it.
ALTER TABLE buses
    ADD COLUMN driver_id    bigint REFERENCES users(id),
    ADD COLUMN conductor_id bigint REFERENCES users(id);

COMMIT;
