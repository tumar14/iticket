BEGIN;

-- Company details the owner keeps up to date, and a registration status. Companies that register themselves start as
-- 'pending' and cannot sign in until the platform operator approves them; existing companies stay 'active'.
ALTER TABLE companies
    ADD COLUMN status         text NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'suspended')),
    ADD COLUMN address        text,
    ADD COLUMN contact_phone  text,
    ADD COLUMN contact_email  text,
    ADD COLUMN permit_number  text;
CREATE UNIQUE INDEX companies_name_lower_key ON companies (lower(name));

-- The route a bus normally runs. Conductors can only start trips for it; owners can override.
ALTER TABLE buses ADD COLUMN route_id bigint REFERENCES routes(id) ON DELETE SET NULL;

-- A fault on a bus. While a fault marked out_of_service is not resolved, the bus cannot start trips.
CREATE TABLE bus_faults (
    id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id       bigint NOT NULL REFERENCES companies(id),
    bus_id           bigint NOT NULL REFERENCES buses(id),
    reported_by      bigint REFERENCES users(id),
    severity         text NOT NULL CHECK (severity IN ('minor', 'out_of_service')),
    description      text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 1000),
    status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_repair', 'resolved')),
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    resolved_at      timestamptz
);
CREATE INDEX bus_faults_bus_idx ON bus_faults (bus_id, status);
CREATE INDEX bus_faults_company_idx ON bus_faults (company_id, status, created_at DESC);

-- Every change to a fault, so the owner can see how it progressed.
CREATE TABLE bus_fault_updates (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    fault_id    bigint NOT NULL REFERENCES bus_faults(id) ON DELETE CASCADE,
    updated_by  bigint REFERENCES users(id),
    status      text NOT NULL CHECK (status IN ('open', 'in_repair', 'resolved')),
    severity    text NOT NULL CHECK (severity IN ('minor', 'out_of_service')),
    note        text CHECK (char_length(note) <= 1000),
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bus_fault_updates_idx ON bus_fault_updates (fault_id, created_at);

COMMIT;
