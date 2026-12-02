-- Operator-set through the admin API only: every SOS from a demo account goes to the demo intake (PRD §18.8).
ALTER TABLE users ADD COLUMN demo boolean NOT NULL DEFAULT false;
