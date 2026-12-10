-- Área (setor) da pessoa: o tipo de despesa mostra primeiro as categorias da área dela
-- (Alimentação, Deslocamento, Viagens e Estadias da área) e as gerais.
-- Sem área preenchida, aparecem todas, como antes.
--
-- Só aditiva.

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS sector text;
