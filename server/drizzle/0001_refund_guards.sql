-- Database-level money invariants (defense in depth).
--
-- The application guardrails (server/src/actions/guardrails.ts) reject unsafe requests with clear reasons, and
-- the UNIQUE constraints in 0000_init.sql stop duplicates. These triggers additionally guarantee that no writer —
-- including a buggy code path or a manual SQL session — can persist a refund that:
--   * exceeds the captured payment,
--   * references a payment belonging to a different order.
-- And that no order can leave 'shipped'/'delivered' for 'cancelled'.

CREATE OR REPLACE FUNCTION refunds_enforce_within_payment() RETURNS trigger AS $$
DECLARE
  paid integer;
  paid_order integer;
BEGIN
  -- Lock the payment row so concurrent refund inserts for the same payment serialize here.
  SELECT amount_cents, order_id INTO paid, paid_order FROM payments WHERE id = NEW.payment_id FOR UPDATE;
  IF paid IS NULL THEN
    RAISE EXCEPTION 'payment % not found', NEW.payment_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF paid_order <> NEW.order_id THEN
    RAISE EXCEPTION 'payment % does not belong to order %', NEW.payment_id, NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.amount_cents > paid THEN
    RAISE EXCEPTION 'refund % exceeds captured payment % for order %', NEW.amount_cents, paid, NEW.order_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_amount_within_payment';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER refunds_amount_within_payment
  BEFORE INSERT OR UPDATE OF amount_cents, payment_id, order_id ON refunds
  FOR EACH ROW EXECUTE FUNCTION refunds_enforce_within_payment();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION orders_enforce_cancel_before_ship() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'cancelled' AND OLD.status IN ('shipped', 'delivered') THEN
    RAISE EXCEPTION 'order % is % and cannot be cancelled', OLD.id, OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_no_cancel_after_ship';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER orders_no_cancel_after_ship
  BEFORE UPDATE OF status ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_enforce_cancel_before_ship();
