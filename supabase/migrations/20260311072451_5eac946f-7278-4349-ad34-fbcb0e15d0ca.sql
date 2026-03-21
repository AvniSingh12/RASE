
DELETE FROM chunks WHERE document_id IN (
  SELECT id FROM (
    SELECT id, filename, ROW_NUMBER() OVER (PARTITION BY filename ORDER BY created_at DESC) as rn
    FROM documents
  ) sub WHERE rn > 1
);

DELETE FROM documents WHERE id IN (
  SELECT id FROM (
    SELECT id, filename, ROW_NUMBER() OVER (PARTITION BY filename ORDER BY created_at DESC) as rn
    FROM documents
  ) sub WHERE rn > 1
);
