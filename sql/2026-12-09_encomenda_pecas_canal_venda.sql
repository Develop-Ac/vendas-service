-- Feature: Encomenda de Peças passa a guardar o canal de venda escolhido pelo
-- vendedor na criação (tela /vendas/encomenda-pecas), exibido na cotação.
--
-- Valores: 'varejo' | 'atacado' | 'atacado_especial'. Encomendas antigas ficam
-- NULL (a tela mostra "Não informado").
--
-- Aplicar MANUALMENTE no Postgres da intranet (não rodar migration).
-- Depois: `npx prisma generate` no vendas-service (o schema.prisma já foi ajustado).

ALTER TABLE ven_encomenda_pecas
  ADD COLUMN IF NOT EXISTS canal_venda VARCHAR(20) NULL;

COMMENT ON COLUMN ven_encomenda_pecas.canal_venda IS
  'Canal de venda da encomenda: varejo | atacado | atacado_especial';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ven_encomenda_pecas_canal_venda_check'
  ) THEN
    ALTER TABLE ven_encomenda_pecas
      ADD CONSTRAINT ven_encomenda_pecas_canal_venda_check
      CHECK (canal_venda IS NULL OR canal_venda IN ('varejo', 'atacado', 'atacado_especial'));
  END IF;
END $$;
