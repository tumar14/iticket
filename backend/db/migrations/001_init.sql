-- iTicket Phase 1 schema (PostgreSQL 16+). Money is stored as integer cents.
-- Every tenant table carries company_id; the API layer must scope every query by it.

BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE companies (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name        text NOT NULL,
    currency    char(3) NOT NULL DEFAULT 'SZL',
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id    bigint REFERENCES companies(id),
    role          text NOT NULL CHECK (role IN ('passenger','conductor','driver','owner','admin')),
    full_name     text NOT NULL,
    phone         text,
    auth_subject  text UNIQUE,
    active        boolean NOT NULL DEFAULT true,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CHECK (role = 'passenger' OR company_id IS NOT NULL)
);

CREATE TABLE buses (
    id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id        bigint NOT NULL REFERENCES companies(id),
    registration      text NOT NULL,
    seat_count        integer NOT NULL CHECK (seat_count > 0),
    standing_capacity integer NOT NULL DEFAULT 0 CHECK (standing_capacity >= 0),
    active            boolean NOT NULL DEFAULT true,
    UNIQUE (company_id, registration)
);

CREATE TABLE seats (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    bus_id       bigint NOT NULL REFERENCES buses(id) ON DELETE CASCADE,
    seat_number  integer NOT NULL CHECK (seat_number > 0),
    label        text,
    layout_row   integer,
    layout_col   integer,
    -- Opaque token printed in the seat QR code. It identifies bus+seat only; it never carries a fare.
    qr_token     text NOT NULL UNIQUE,
    blocked      boolean NOT NULL DEFAULT false,
    UNIQUE (bus_id, seat_number)
);

CREATE TABLE routes (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id  bigint NOT NULL REFERENCES companies(id),
    name        text NOT NULL,
    active      boolean NOT NULL DEFAULT true,
    UNIQUE (company_id, name)
);

CREATE TABLE stops (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id  bigint NOT NULL REFERENCES companies(id),
    name        text NOT NULL,
    latitude    numeric(9,6) CHECK (latitude BETWEEN -90 AND 90),
    longitude   numeric(9,6) CHECK (longitude BETWEEN -180 AND 180),
    UNIQUE (company_id, name)
);

-- Stop order in the route's "outbound" direction. Inbound trips walk the same list in reverse.
CREATE TABLE route_stops (
    route_id         bigint NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
    stop_id          bigint NOT NULL REFERENCES stops(id),
    sequence         integer NOT NULL CHECK (sequence > 0),
    distance_from_start_m integer NOT NULL DEFAULT 0 CHECK (distance_from_start_m >= 0),
    PRIMARY KEY (route_id, sequence),
    UNIQUE (route_id, stop_id)
);

-- Fares come from this table only, never from GPS or distance. A rule applies in both directions.
CREATE TABLE fare_rules (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    route_id       bigint NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
    stop_a_id      bigint NOT NULL REFERENCES stops(id),
    stop_b_id      bigint NOT NULL REFERENCES stops(id),
    amount_cents   integer NOT NULL CHECK (amount_cents >= 0),
    effective_from timestamptz NOT NULL DEFAULT now(),
    effective_to   timestamptz,
    CHECK (stop_a_id <> stop_b_id),
    CHECK (effective_to IS NULL OR effective_to > effective_from),
    EXCLUDE USING gist (
        route_id WITH =,
        (LEAST(stop_a_id, stop_b_id)) WITH =,
        (GREATEST(stop_a_id, stop_b_id)) WITH =,
        tstzrange(effective_from, effective_to) WITH &&
    )
);

CREATE TABLE trips (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id    bigint NOT NULL REFERENCES companies(id),
    bus_id        bigint NOT NULL REFERENCES buses(id),
    route_id      bigint NOT NULL REFERENCES routes(id),
    direction     text NOT NULL CHECK (direction IN ('outbound','inbound')),
    driver_id     bigint REFERENCES users(id),
    conductor_id  bigint REFERENCES users(id),
    status        text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','active','completed','cancelled')),
    departed_at   timestamptz,
    arrived_at    timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now()
);
-- One live trip per bus at a time.
CREATE UNIQUE INDEX trips_one_active_per_bus ON trips (bus_id) WHERE status = 'active';

CREATE TABLE tickets (
    id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id       bigint NOT NULL REFERENCES companies(id),
    trip_id          bigint NOT NULL REFERENCES trips(id),
    ticket_no        text NOT NULL,
    seat_id          bigint REFERENCES seats(id),          -- NULL = authorised standing passenger
    passenger_id     bigint REFERENCES users(id),
    passenger_name   text,
    board_stop_id    bigint NOT NULL REFERENCES stops(id),
    alight_stop_id   bigint NOT NULL REFERENCES stops(id),
    -- Positions of the stops along this trip's direction of travel (0-based). Used for seat overlap.
    board_pos        integer NOT NULL CHECK (board_pos >= 0),
    alight_pos       integer NOT NULL,
    fare_rule_id     bigint NOT NULL REFERENCES fare_rules(id),
    fare_cents       integer NOT NULL CHECK (fare_cents >= 0),
    source           text NOT NULL CHECK (source IN ('passenger_qr','passenger_seatmap','conductor')),
    status           text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','completed','cancelled')),
    alighted_at      timestamptz,
    issued_by        bigint REFERENCES users(id),
    -- Generated on the device so offline syncs can be retried without creating duplicates.
    client_ticket_id uuid NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    CHECK (alight_pos > board_pos),
    CHECK (board_stop_id <> alight_stop_id),
    UNIQUE (company_id, ticket_no),
    UNIQUE (company_id, client_ticket_id),
    -- A seat can be reused on the same trip as long as the stop ranges do not overlap.
    -- Half-open ranges: Mbabane->Manzini [0,1) and Manzini->Nhlangano [1,4) do not conflict.
    EXCLUDE USING gist (
        trip_id WITH =,
        seat_id WITH =,
        int4range(board_pos, alight_pos) WITH &&
    ) WHERE (status <> 'cancelled' AND seat_id IS NOT NULL)
);
CREATE INDEX tickets_trip_idx ON tickets (trip_id);

CREATE TABLE payments (
    id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id       bigint NOT NULL REFERENCES companies(id),
    ticket_id        bigint NOT NULL REFERENCES tickets(id),
    method           text NOT NULL CHECK (method IN ('cash','mobile_money','card','wallet')),
    amount_cents     integer NOT NULL CHECK (amount_cents > 0),   -- applied to the fare
    tendered_cents   integer NOT NULL,                            -- handed over by the passenger
    change_cents     integer NOT NULL DEFAULT 0 CHECK (change_cents >= 0),
    recorded_by      bigint REFERENCES users(id),
    -- Device-generated id for idempotent offline sync.
    client_payment_id uuid NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    CHECK (tendered_cents = amount_cents + change_cents),
    UNIQUE (company_id, client_payment_id)
);
CREATE INDEX payments_ticket_idx ON payments (ticket_id);

CREATE TABLE gps_locations (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    trip_id     bigint NOT NULL REFERENCES trips(id),
    recorded_at timestamptz NOT NULL,
    latitude    numeric(9,6) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
    longitude   numeric(9,6) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
    speed_kmh   numeric(5,1) CHECK (speed_kmh >= 0),
    UNIQUE (trip_id, recorded_at)
);

COMMIT;
