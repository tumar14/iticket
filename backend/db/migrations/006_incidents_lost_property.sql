BEGIN;

CREATE TABLE incidents (
    id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id         bigint NOT NULL REFERENCES companies(id),
    bus_id             bigint NOT NULL REFERENCES buses(id),
    trip_id            bigint REFERENCES trips(id),
    reported_by        bigint REFERENCES users(id),
    kind               text NOT NULL CHECK (kind IN ('breakdown','accident','security','route_disruption','passenger_emergency','other')),
    description        text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 1000),
    latitude           numeric(9,6) CHECK (latitude BETWEEN -90 AND 90),
    longitude          numeric(9,6) CHECK (longitude BETWEEN -180 AND 180),
    status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved')),
    resolution_note    text CHECK (char_length(resolution_note) <= 1000),
    resolved_at        timestamptz,
    created_at         timestamptz NOT NULL DEFAULT now(),
    -- Device-generated, so a report sent twice from a flaky connection is stored once.
    client_incident_id uuid NOT NULL,
    UNIQUE (company_id, client_incident_id)
);
CREATE INDEX incidents_inbox_idx ON incidents (company_id, status, created_at DESC);

-- Lost items reported by passengers, and found items logged by the crew. Contact details are personal data:
-- only owners/admins can read them.
CREATE TABLE lost_property (
    id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id       bigint NOT NULL REFERENCES companies(id),
    bus_id           bigint NOT NULL REFERENCES buses(id),
    trip_id          bigint REFERENCES trips(id),
    report_type      text NOT NULL CHECK (report_type IN ('lost','found')),
    item_description text NOT NULL CHECK (char_length(item_description) BETWEEN 1 AND 500),
    journey_date     date,
    approx_time      text CHECK (char_length(approx_time) <= 40),
    seat_number      integer CHECK (seat_number > 0),
    contact_name     text CHECK (char_length(contact_name) <= 100),
    contact_phone    text CHECK (char_length(contact_phone) <= 30),
    contact_email    text CHECK (char_length(contact_email) <= 200),
    reported_by      bigint REFERENCES users(id),
    status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open','matched','returned','closed')),
    note             text CHECK (char_length(note) <= 1000),
    created_at       timestamptz NOT NULL DEFAULT now(),
    client_item_id   uuid,
    CHECK (report_type = 'found' OR contact_phone IS NOT NULL OR contact_email IS NOT NULL)
);
CREATE UNIQUE INDEX lost_property_client_key ON lost_property (company_id, client_item_id) WHERE client_item_id IS NOT NULL;
CREATE INDEX lost_property_inbox_idx ON lost_property (company_id, status, created_at DESC);

COMMIT;
