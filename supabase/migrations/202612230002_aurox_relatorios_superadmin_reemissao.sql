-- Superadmin pode reemitir relatórios ilimitadamente para qualquer empresa.
-- A aplicação mantém a regra de uma emissão por semana para admin e vendedor,
-- com trava transacional por empresa/escopo/semana. Removemos a unicidade física
-- para permitir snapshots adicionais autorizados pelo superadmin.
ALTER TABLE public.aurox_relatorios_semanais
  DROP CONSTRAINT IF EXISTS aurox_relatorios_semanais_unq;
