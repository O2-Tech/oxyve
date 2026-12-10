-- Nota de marmitas em mais de um mês (pedido da Telma, 10/12/2026).
--
-- A nota de marmitas (food_days > 1) pode ser lançada de novo, com a mesma foto, em
-- outro ciclo: uma vez por ciclo, e a soma dos lançamentos não passa do valor da nota.
-- note_cents guarda o valor total da nota (o amount_cents é o lançado, até o teto).
-- Fora das marmitas, o mesmo comprovante continua bloqueado em duas despesas.
--
-- Só aditiva: ADD COLUMN IF NOT EXISTS e CREATE OR REPLACE.

ALTER TABLE public.expenses ADD COLUMN IF NOT EXISTS note_cents integer;

CREATE OR REPLACE FUNCTION public.tg_expenses_regras()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _today date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  _kind text; _limit int; _start date; _end date;
  _month_used bigint; _day_used bigint; _cap bigint; _note_used bigint;
BEGIN
  IF TG_OP = 'INSERT' OR NEW.date IS DISTINCT FROM OLD.date THEN
    IF NEW.date > _today THEN
      RAISE EXCEPTION 'A data da despesa não pode ser futura.';
    END IF;
    IF NEW.date < public.expense_min_date_for(NEW.org_id, NEW.user_id, _today) THEN
      RAISE EXCEPTION 'Só é possível lançar despesas a partir de %.', to_char(public.expense_min_date_for(NEW.org_id, NEW.user_id, _today), 'DD/MM/YYYY');
    END IF;
  END IF;

  IF NEW.receipt_hash IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.receipt_hash IS DISTINCT FROM OLD.receipt_hash
       OR (NEW.food_days > 1 AND (NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
                                  OR NEW.note_cents IS DISTINCT FROM OLD.note_cents
                                  OR NEW.date IS DISTINCT FROM OLD.date))) THEN
    IF NEW.food_days > 1 AND NEW.note_cents IS NOT NULL AND NOT NEW.is_event THEN
      -- Nota de marmitas pode valer para mais de um mês (uma vez por mês), e a soma
      -- dos lançamentos não passa do valor da nota.
      PERFORM 1 FROM public.expenses e
       WHERE e.user_id = NEW.user_id AND e.receipt_hash = NEW.receipt_hash
         AND e.status <> 'rejected' AND e.id <> NEW.id AND e.food_days <= 1;
      IF FOUND THEN
        RAISE EXCEPTION 'Este comprovante já foi lançado em outra despesa. Se for outra nota, fotografe a nota correta.';
      END IF;
      SELECT cb.cycle_start, cb.cycle_end INTO _start, _end FROM public.cycle_bounds(NEW.org_id, NEW.date) cb;
      PERFORM 1 FROM public.expenses e
       WHERE e.user_id = NEW.user_id AND e.receipt_hash = NEW.receipt_hash
         AND e.status <> 'rejected' AND e.id <> NEW.id AND e.date BETWEEN _start AND _end;
      IF FOUND THEN
        RAISE EXCEPTION 'Esta nota de marmitas já foi lançada neste mês. O restante dela entra no mês seguinte.';
      END IF;
      SELECT COALESCE(SUM(e.amount_cents), 0) INTO _note_used FROM public.expenses e
       WHERE e.user_id = NEW.user_id AND e.receipt_hash = NEW.receipt_hash
         AND e.status <> 'rejected' AND e.id <> NEW.id;
      IF _note_used + NEW.amount_cents > NEW.note_cents THEN
        RAISE EXCEPTION 'Esta nota de marmitas é de R$ % e já foi usada em R$ %. Neste mês dá para lançar até R$ %.',
          public.brl(NEW.note_cents), public.brl(_note_used), public.brl(GREATEST(NEW.note_cents - _note_used, 0));
      END IF;
    ELSE
      PERFORM 1 FROM public.expenses e
       WHERE e.user_id = NEW.user_id AND e.receipt_hash = NEW.receipt_hash
         AND e.status <> 'rejected' AND e.id <> NEW.id;
      IF FOUND THEN
        RAISE EXCEPTION 'Este comprovante já foi lançado em outra despesa. Se for outra nota, fotografe a nota correta.';
      END IF;
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.date IS DISTINCT FROM OLD.date OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
     OR NEW.category_id IS DISTINCT FROM OLD.category_id
     OR NEW.description IS DISTINCT FROM OLD.description
     OR NEW.receipt_hash IS DISTINCT FROM OLD.receipt_hash
     OR NEW.possible_duplicate_of IS DISTINCT FROM OLD.possible_duplicate_of THEN
    -- Duas notas com foto (hashes diferentes) de fornecedores diferentes não são
    -- duplicidade: é só mais de uma refeição no dia (o teto diário já cuida).
    SELECT e.id INTO NEW.possible_duplicate_of FROM public.expenses e
     WHERE e.user_id = NEW.user_id AND e.date = NEW.date AND e.amount_cents = NEW.amount_cents
       AND e.category_id IS NOT DISTINCT FROM NEW.category_id
       AND (e.receipt_hash IS NULL OR NEW.receipt_hash IS NULL
            OR lower(btrim(e.description)) = lower(btrim(NEW.description)))
       AND e.status <> 'rejected' AND e.id <> NEW.id
     ORDER BY e.created_at, e.id
     LIMIT 1;
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.amount_cents IS NOT DISTINCT FROM OLD.amount_cents
     AND NEW.date IS NOT DISTINCT FROM OLD.date
     AND NEW.category_id IS NOT DISTINCT FROM OLD.category_id
     AND NEW.food_days IS NOT DISTINCT FROM OLD.food_days
     AND NEW.is_event IS NOT DISTINCT FROM OLD.is_event
     AND NEW.is_reimbursable IS NOT DISTINCT FROM OLD.is_reimbursable
     AND NEW.reimbursable_cents IS NOT DISTINCT FROM OLD.reimbursable_cents
     AND NEW.is_out_of_policy IS NOT DISTINCT FROM OLD.is_out_of_policy
     AND NEW.reimbursable_cents IS NOT NULL THEN
    RETURN NEW;
  END IF;

  NEW.reimbursable_cents := NEW.amount_cents;
  SELECT kind INTO _kind FROM public.expense_categories WHERE id = NEW.category_id;

  IF NOT NEW.is_reimbursable THEN
    NEW.is_out_of_policy := NEW.is_event;
    RETURN NEW;
  END IF;

  IF _kind IS DISTINCT FROM 'food' THEN
    NEW.is_out_of_policy := NEW.is_event;
    RETURN NEW;
  END IF;
  IF NEW.is_event THEN
    NEW.is_out_of_policy := true;
    RETURN NEW;
  END IF;

  SELECT food_daily_limit_cents INTO _limit FROM public.expense_policies WHERE org_id = NEW.org_id;
  IF _limit IS NULL OR _limit <= 0 THEN
    NEW.is_out_of_policy := false;
    RETURN NEW;
  END IF;

  SELECT cb.cycle_start, cb.cycle_end INTO _start, _end FROM public.cycle_bounds(NEW.org_id, NEW.date) cb;

  SELECT COALESCE(SUM(COALESCE(e.reimbursable_cents, e.amount_cents)), 0) INTO _month_used
    FROM public.expenses e JOIN public.expense_categories ec ON ec.id = e.category_id
   WHERE e.user_id = NEW.user_id AND ec.kind = 'food' AND NOT e.is_event AND e.is_reimbursable
     AND e.date BETWEEN _start AND _end AND e.status <> 'rejected' AND e.id <> NEW.id;

  IF NEW.food_days > 1 THEN
    _cap := NEW.food_days::bigint * _limit;
  ELSE
    SELECT COALESCE(SUM(COALESCE(e.reimbursable_cents, e.amount_cents)), 0) INTO _day_used
      FROM public.expenses e JOIN public.expense_categories ec ON ec.id = e.category_id
     WHERE e.user_id = NEW.user_id AND ec.kind = 'food' AND NOT e.is_event AND e.is_reimbursable
       AND e.food_days = 1 AND e.date = NEW.date AND e.status <> 'rejected' AND e.id <> NEW.id;
    _cap := GREATEST(_limit - _day_used, 0);
  END IF;

  _cap := LEAST(_cap, GREATEST(public.business_days(_start, _end)::bigint * _limit - _month_used, 0));
  NEW.reimbursable_cents := LEAST(NEW.amount_cents::bigint, _cap)::int;
  NEW.is_out_of_policy := false;
  RETURN NEW;
END;
$function$;
