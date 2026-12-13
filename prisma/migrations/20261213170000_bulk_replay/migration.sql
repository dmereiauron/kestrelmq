ALTER TABLE deliveries ADD COLUMN bulk_replay_pending boolean NOT NULL DEFAULT false;
CREATE INDEX deliveries_bulk_replay_idx ON deliveries(updated_at, id)
  WHERE bulk_replay_pending AND status = 'PENDING';
