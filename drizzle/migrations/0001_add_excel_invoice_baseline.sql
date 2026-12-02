CREATE OR REPLACE FUNCTION public.initialize_excel_invoice_baseline(
  p_workbook_id text,
  p_worksheet_id text,
  p_rows jsonb
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_baseline_complete boolean;
  v_row record;
  v_quantity_text text;
  v_quantity integer;
  v_segment_index integer;
BEGIN
  IF p_workbook_id IS NULL OR length(p_workbook_id) > 1024
    OR p_worksheet_id IS NULL OR length(p_worksheet_id) > 255
    OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid Excel baseline data';
  END IF;

  INSERT INTO public.excel_invoice_sync_workbooks (workbook_id, worksheet_id, baseline_complete)
  VALUES (p_workbook_id, p_worksheet_id, false)
  ON CONFLICT (workbook_id, worksheet_id) DO NOTHING;

  SELECT baseline_complete
  INTO v_baseline_complete
  FROM public.excel_invoice_sync_workbooks
  WHERE workbook_id = p_workbook_id AND worksheet_id = p_worksheet_id
  FOR UPDATE;

  IF v_baseline_complete THEN
    RETURN false;
  END IF;

  FOR v_row IN
    SELECT *
    FROM jsonb_to_recordset(p_rows) AS source_rows(
      row_number integer,
      medicine_name text,
      quantities jsonb
    )
  LOOP
    IF v_row.row_number IS NULL OR v_row.row_number < 1
      OR jsonb_typeof(COALESCE(v_row.quantities, '[]'::jsonb)) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Invalid worksheet row in Excel baseline data';
    END IF;

    INSERT INTO public.excel_invoice_sync_rows (
      workbook_id, worksheet_id, row_number, medicine_name, last_quantities
    ) VALUES (
      p_workbook_id, p_worksheet_id, v_row.row_number,
      COALESCE(v_row.medicine_name, ''), COALESCE(v_row.quantities, '[]'::jsonb)
    )
    ON CONFLICT (workbook_id, worksheet_id, row_number)
    DO UPDATE SET
      medicine_name = EXCLUDED.medicine_name,
      last_quantities = EXCLUDED.last_quantities,
      updated_at = now();

    v_segment_index := 0;
    FOR v_quantity_text IN
      SELECT value
      FROM jsonb_array_elements_text(COALESCE(v_row.quantities, '[]'::jsonb)) AS segment(value)
    LOOP
      IF v_quantity_text !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'Excel invoice quantities must be positive whole numbers';
      END IF;
      v_quantity := v_quantity_text::integer;
      IF v_quantity < 1 THEN
        RAISE EXCEPTION 'Excel invoice quantities must be positive whole numbers';
      END IF;

      INSERT INTO public.excel_invoice_sync_segments (
        workbook_id, worksheet_id, row_number, segment_index,
        quantity, medicine_name, status
      ) VALUES (
        p_workbook_id, p_worksheet_id, v_row.row_number, v_segment_index,
        v_quantity, COALESCE(NULLIF(trim(v_row.medicine_name), ''), 'Unknown medicine'), 'baseline'
      )
      ON CONFLICT (workbook_id, worksheet_id, row_number, segment_index) DO NOTHING;

      v_segment_index := v_segment_index + 1;
    END LOOP;
  END LOOP;

  UPDATE public.excel_invoice_sync_workbooks
  SET baseline_complete = true, updated_at = now()
  WHERE workbook_id = p_workbook_id AND worksheet_id = p_worksheet_id;

  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.initialize_excel_invoice_baseline(text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.initialize_excel_invoice_baseline(text, text, jsonb) TO service_role;