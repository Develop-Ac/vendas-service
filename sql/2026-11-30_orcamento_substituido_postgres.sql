-- ============================================================================
-- Orçamento do Atacado — orçamento substituído (30/11/2026)
-- Aplicar MANUALMENTE no Postgres da intranet (banco `intranet` da .144),
-- ANTES do deploy do vendas-service. Não é migration. Idempotente
-- (IF NOT EXISTS): pode rodar de novo sem efeito.
--
-- Quando o cliente pede um orçamento novo no lugar de um antigo, o antigo
-- sai do funil como "substituído": pelo botão Unificar (origem BOTAO) ou pela
-- rotina diária que acha o par sozinha (origem ROTINA). `orcamento` e
-- `substituto` usam a chave do funil: nº do Celta positivo, nº da intranet
-- negativo (a mesma de ven_orcamento_desfecho). `orcamento_id` e
-- `substituto_id` só existem quando o orçamento está na intranet;
-- `status_anterior` guarda o status da intranet antes de virar SUBSTITUIDO,
-- para o desfazer devolver a ele. O status de ven_orcamento é texto livre:
-- o valor SUBSTITUIDO não precisa de alteração.
--
-- Em ven_orcamento_desfecho, `descartado_em` marca o motivo de perda cuja
-- nota do próprio orçamento saiu depois: o histórico fica, mas o motivo não
-- conta nas estatísticas.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS ven_orcamento_substituido (
  id              TEXT PRIMARY KEY,
  empresa         INTEGER NOT NULL DEFAULT 3,
  orcamento       INTEGER NOT NULL,
  orcamento_id    TEXT,
  substituto      INTEGER NOT NULL,
  substituto_id   TEXT,
  origem          TEXT NOT NULL,
  status_anterior TEXT,
  fixado_em       TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE ven_orcamento_substituido ADD COLUMN IF NOT EXISTS fixado_em TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS uq_ven_orc_substituido_orcamento
  ON ven_orcamento_substituido (empresa, orcamento);
CREATE INDEX IF NOT EXISTS idx_ven_orc_substituido_orcamento_id
  ON ven_orcamento_substituido (orcamento_id);
CREATE INDEX IF NOT EXISTS idx_ven_orc_substituido_substituto_id
  ON ven_orcamento_substituido (substituto_id);

ALTER TABLE ven_orcamento_desfecho ADD COLUMN IF NOT EXISTS descartado_em TIMESTAMPTZ;

COMMENT ON TABLE ven_orcamento_substituido IS
  'Orçamento que saiu do funil por ter sido substituído por outro (botão Unificar ou rotina diária)';
COMMENT ON COLUMN ven_orcamento_substituido.orcamento IS
  'Chave do funil: nº do Celta positivo, nº da intranet negativo (a mesma de ven_orcamento_desfecho)';
COMMENT ON COLUMN ven_orcamento_substituido.origem IS
  'BOTAO (Unificar na tela) | ROTINA (rotina diária)';
COMMENT ON COLUMN ven_orcamento_substituido.fixado_em IS
  'Unificado enviado ao cliente (só BOTAO): cancelar o unificado não devolve mais os anteriores';
COMMENT ON COLUMN ven_orcamento_desfecho.descartado_em IS
  'Nota do próprio orçamento saiu depois do motivo: o histórico fica, mas o motivo não conta nas estatísticas';

COMMIT;
