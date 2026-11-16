-- Manual Trustpilot review request for portal orders (staff-triggered from
-- Retool's Order Detail page; never automatic). Adds the 'review_request'
-- value to communication_log.type so each send is logged against the order.
-- notification_preferences is deliberately NOT widened: there is no customer
-- mute toggle for a manual staff action.

alter table public.communication_log drop constraint communication_log_type_check;
alter table public.communication_log add constraint communication_log_type_check
  check (type = any (array[
    'order_confirmation', 'dispatched', 'checkin_sent', 'checkin_received',
    'return_in_transit', 'review_request'
  ]));
