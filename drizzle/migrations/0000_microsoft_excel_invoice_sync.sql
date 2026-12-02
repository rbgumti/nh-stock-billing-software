CREATE TABLE public.app_user_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  connector_id text NOT NULL,
  connection_key_ciphertext text NOT NULL,
  reconnect_required boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, connector_id)
);
GRANT ALL ON public.app_user_connections TO service_role;
ALTER TABLE public.app_user_connections ENABLE ROW LEVEL SECURITY;

CREATE TABLE public.excel_invoice_sync_workbooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workbook_id text NOT NULL,
  worksheet_id text NOT NULL,
  baseline_complete boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workbook_id, worksheet_id)
);
GRANT ALL ON public.excel_invoice_sync_workbooks TO service_role;
ALTER TABLE public.excel_invoice_sync_workbooks ENABLE ROW LEVEL SECURITY;

CREATE TABLE public.excel_invoice_sync_rows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workbook_id text NOT NULL,
  worksheet_id text NOT NULL,
  row_number integer NOT NULL,
  medicine_name text NOT NULL DEFAULT '',
  last_quantities jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workbook_id, worksheet_id, row_number)
);
GRANT ALL ON public.excel_invoice_sync_rows TO service_role;
ALTER TABLE public.excel_invoice_sync_rows ENABLE ROW LEVEL SECURITY;

CREATE TABLE public.excel_invoice_sync_segments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workbook_id text NOT NULL,
  worksheet_id text NOT NULL,
  row_number integer NOT NULL,
  segment_index integer NOT NULL,
  quantity integer NOT NULL,
  medicine_name text NOT NULL,
  status text NOT NULL DEFAULT 'baseline',
  invoice_id uuid,
  invoice_number text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workbook_id, worksheet_id, row_number, segment_index)
);
GRANT ALL ON public.excel_invoice_sync_segments TO service_role;
ALTER TABLE public.excel_invoice_sync_segments ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.create_excel_sync_invoice(
  p_workbook_id text,
  p_worksheet_id text,
  p_sheet_name text,
  p_row_number integer,
  p_segment_index integer,
  p_quantity integer,
  p_medicine_name text,
  p_patient_id uuid,
  p_patient_name text,
  p_patient_phone text,
  p_created_by uuid,
  p_stock_item_id integer,
  p_unit_price numeric,
  p_batch_no text,
  p_expiry_date text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_segment_id uuid;
  v_deducted_stock_id integer;
  v_unit_price numeric(12,5);
  v_line_total numeric(12,2);
  v_fy_year integer;
  v_fy_suffix text;
  v_prefix text;
  v_next_number bigint;
  v_invoice_number text;
  v_invoice_id uuid;
BEGIN
  IF p_workbook_id IS NULL OR length(p_workbook_id) > 1024
    OR p_worksheet_id IS NULL OR length(p_worksheet_id) > 255
    OR p_sheet_name IS NULL OR length(p_sheet_name) > 255
    OR p_row_number < 1 OR p_segment_index < 0
    OR p_quantity IS NULL OR p_quantity < 1
    OR p_medicine_name IS NULL OR length(trim(p_medicine_name)) = 0
    OR p_patient_id IS NULL OR p_created_by IS NULL
    OR p_unit_price IS NULL OR p_unit_price < 0 THEN
    RAISE EXCEPTION 'Invalid Excel invoice details';
  END IF;

  INSERT INTO public.excel_invoice_sync_segments (
    workbook_id, worksheet_id, row_number, segment_index, quantity,
    medicine_name, status
  ) VALUES (
    p_workbook_id, p_worksheet_id, p_row_number, p_segment_index,
    p_quantity, p_medicine_name, 'processing'
  )
  ON CONFLICT (workbook_id, worksheet_id, row_number, segment_index) DO NOTHING
  RETURNING id INTO v_segment_id;

  IF v_segment_id IS NULL THEN
    RETURN jsonb_build_object('created', false, 'reason', 'already_processed');
  END IF;

  v_fy_year := EXTRACT(YEAR FROM timezone('Asia/Kolkata', now()))::integer;
  IF EXTRACT(MONTH FROM timezone('Asia/Kolkata', now()))::integer < 4 THEN
    v_fy_year := v_fy_year - 1;
  END IF;
  v_fy_suffix := right(v_fy_year::text, 2) || '-' || right((v_fy_year + 1)::text, 2);
  v_prefix := 'NH/INV-' || v_fy_suffix || '-';
  PERFORM pg_advisory_xact_lock(hashtextextended(v_prefix, 0));

  SELECT COALESCE(MAX(
    CASE
      WHEN suffix ~ '^[0-9]+$' THEN suffix::bigint
      ELSE NULL
    END
  ), 0) + 1
  INTO v_next_number
  FROM (
    SELECT substring(invoice_number FROM char_length(v_prefix) + 1) AS suffix
    FROM public.invoices
    WHERE invoice_number LIKE v_prefix || '%'
  ) AS invoice_suffixes;
  v_invoice_number := v_prefix || lpad(v_next_number::text, 4, '0');

  v_unit_price := round(p_unit_price, 5);
  v_line_total := round(v_unit_price * p_quantity, 2);

  IF p_stock_item_id IS NOT NULL THEN
    UPDATE public.stock_items
    SET current_stock = current_stock - p_quantity,
        updated_at = now()
    WHERE item_id = p_stock_item_id
      AND is_active = true
      AND current_stock >= p_quantity
    RETURNING item_id INTO v_deducted_stock_id;
  END IF;

  INSERT INTO public.invoices (
    invoice_number, patient_id, patient_name, patient_phone, invoice_date,
    subtotal, discount, tax, total, payment_method, payment_status, status,
    notes, created_by
  ) VALUES (
    v_invoice_number, p_patient_id, p_patient_name, COALESCE(p_patient_phone, ''), now(),
    v_line_total, 0, 0, v_line_total, 'Cash', 'Paid', 'Paid',
    'Auto-synced from Excel workbook: ' || p_sheet_name || ' row ' || p_row_number || ' entry ' || (p_segment_index + 1),
    p_created_by
  )
  RETURNING id INTO v_invoice_id;

  INSERT INTO public.invoice_items (
    invoice_id, medicine_id, medicine_name, batch_no, expiry_date,
    mrp, quantity, unit_price, total
  ) VALUES (
    v_invoice_id,
    v_deducted_stock_id,
    p_medicine_name,
    CASE WHEN v_deducted_stock_id IS NOT NULL THEN p_batch_no ELSE NULL END,
    CASE WHEN v_deducted_stock_id IS NOT NULL THEN p_expiry_date ELSE NULL END,
    v_unit_price,
    p_quantity,
    v_unit_price,
    v_line_total
  );

  UPDATE public.excel_invoice_sync_segments
  SET status = 'created', invoice_id = v_invoice_id,
      invoice_number = v_invoice_number, updated_at = now()
  WHERE id = v_segment_id;

  RETURN jsonb_build_object(
    'created', true,
    'invoice_id', v_invoice_id,
    'invoice_number', v_invoice_number,
    'stock_deducted', v_deducted_stock_id IS NOT NULL
  );
END;
$$;
REVOKE ALL ON FUNCTION public.create_excel_sync_invoice(text, text, text, integer, integer, integer, text, uuid, text, text, uuid, integer, numeric, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_excel_sync_invoice(text, text, text, integer, integer, integer, text, uuid, text, text, uuid, integer, numeric, text, text) TO service_role;