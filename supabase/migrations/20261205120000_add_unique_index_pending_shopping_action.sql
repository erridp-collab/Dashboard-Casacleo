-- Al massimo una SPESA "DA_FARE" per organizzazione: impedisce che due
-- sincronizzazioni magazzino in parallelo ne creino due.
--
-- ATTENZIONE: applicare DOPO aver pubblicato il codice che gestisce l'errore di
-- duplicato (lib/stock.ts) e la riapertura di una spesa completata.
create unique index if not exists actions_org_pending_shopping_key
  on public.actions (organization_id)
  where action_type = 'SPESA' and status = 'DA_FARE' and booking_id is null;
