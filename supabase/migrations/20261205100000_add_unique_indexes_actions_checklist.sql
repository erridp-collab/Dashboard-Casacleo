-- Impedisce le azioni duplicate create da due sincronizzazioni prenotazioni in
-- parallelo. Indice parziale: le azioni senza prenotazione (SPESA, manutenzioni
-- manuali) non sono toccate.
--
-- ATTENZIONE: fallisce se esistono ancora duplicati. Vanno rimossi prima.
create unique index if not exists actions_org_booking_type_date_key
  on public.actions (organization_id, booking_id, action_type, action_date)
  where booking_id is not null;

-- Stessa protezione per le voci di checklist.
create unique index if not exists action_checklist_action_item_key
  on public.action_checklist (action_id, item);
