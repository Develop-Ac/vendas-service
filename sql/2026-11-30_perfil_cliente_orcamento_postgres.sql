-- ============================================================================
-- Orçamento do Atacado — perfil do cliente pelos desfechos (30/11/2026)
-- Aplicar MANUALMENTE no Postgres da intranet (banco `intranet` da .144),
-- ANTES do deploy do vendas-service. Não é migration. Idempotente
-- (IF NOT EXISTS): pode rodar de novo sem efeito.
--
-- Uma linha por cliente, regravada inteira a cada cálculo (janela de 90 dias,
-- `janela_de` a `janela_ate`). Só a gestão de vendas lê; o vendedor nunca vê.
-- A tabela nasce vazia: a primeira carga vem de
-- POST /carteirizacao/gestao/perfil-clientes/recalcular ou da rotina das 02:30.
--
-- A sugestão de contato do motivo "Sem resposta" não precisa de SQL: é
-- calculada na leitura da fila. Não há rota nova no front, então não há SQL
-- de sis_permissoes nesta entrega.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS ven_cliente_perfil_orcamento (
  id            TEXT PRIMARY KEY,
  empresa       INTEGER NOT NULL DEFAULT 3,
  cli_codigo    INTEGER NOT NULL,
  cli_nome      TEXT,
  rep_codigo    INTEGER,
  rep_nome      TEXT,
  janela_de     DATE NOT NULL,
  janela_ate    DATE NOT NULL,
  negociacoes   INTEGER NOT NULL,
  ganhas        INTEGER NOT NULL,
  valor_cotado  NUMERIC(15,2) NOT NULL,
  valor_fechado NUMERIC(15,2) NOT NULL,
  rotulo        TEXT,
  motivos       JSONB NOT NULL,
  whatsapp      JSONB NOT NULL,
  nao_ganhas    JSONB NOT NULL,
  grupos        JSONB NOT NULL,
  calculado_em  TIMESTAMPTZ NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_ven_cli_perfil_orc_cli
  ON ven_cliente_perfil_orcamento (empresa, cli_codigo);
CREATE INDEX IF NOT EXISTS idx_ven_cli_perfil_orc_rotulo
  ON ven_cliente_perfil_orcamento (rotulo);

COMMENT ON TABLE ven_cliente_perfil_orcamento IS
  'Perfil do cliente do atacado pelos desfechos dos orçamentos (só gestão de vendas); uma linha por cliente, regravada a cada cálculo';
COMMENT ON COLUMN ven_cliente_perfil_orcamento.janela_de IS
  'Início da janela de 90 dias usada no cálculo';
COMMENT ON COLUMN ven_cliente_perfil_orcamento.janela_ate IS
  'Fim da janela de 90 dias usada no cálculo';
COMMENT ON COLUMN ven_cliente_perfil_orcamento.rotulo IS
  'SO_COTA | NAO_RESPONDE | COMPRA_POUCO | null (menos de 5 negociações ou nenhum corte atingido)';
COMMENT ON COLUMN ven_cliente_perfil_orcamento.motivos IS
  'Contagem por motivo das não ganhas (inclui SEM_APONTAMENTO)';
COMMENT ON COLUMN ven_cliente_perfil_orcamento.whatsapp IS
  'Contagem das não ganhas por nível de conversa no WhatsApp';
COMMENT ON COLUMN ven_cliente_perfil_orcamento.nao_ganhas IS
  'Orçamentos não ganhos com motivo e nível de WhatsApp';
COMMENT ON COLUMN ven_cliente_perfil_orcamento.grupos IS
  'Situação do cliente por grupo de produto';

COMMIT;
