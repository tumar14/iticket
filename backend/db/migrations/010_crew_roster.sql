BEGIN;

-- A bus can have a standby driver and several conductors. Any conductor assigned to a bus may start trips on it.
ALTER TABLE buses ADD COLUMN standby_driver_id bigint REFERENCES users(id);
ALTER TABLE buses ADD CONSTRAINT buses_standby_differs CHECK (standby_driver_id IS NULL OR standby_driver_id IS DISTINCT FROM driver_id);

CREATE TABLE bus_conductors (
    bus_id   bigint NOT NULL REFERENCES buses(id) ON DELETE CASCADE,
    user_id  bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (bus_id, user_id)
);
CREATE INDEX bus_conductors_user_idx ON bus_conductors (user_id);

INSERT INTO bus_conductors (bus_id, user_id) SELECT id, conductor_id FROM buses WHERE conductor_id IS NOT NULL;
ALTER TABLE buses DROP COLUMN conductor_id;

COMMIT;
