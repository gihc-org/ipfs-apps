-- Bevar eksisterende rum og deres ejer-nøgler under navneskiftet.
ALTER TABLE lofts RENAME TO kroge;
ALTER TABLE kroge RENAME CONSTRAINT lofts_pkey TO kroge_pkey;
ALTER INDEX idx_lofts_last_active RENAME TO idx_kroge_last_active;
