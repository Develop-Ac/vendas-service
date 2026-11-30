import { round2 } from './regua';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { ven_bolsa_oportunidade, ven_produto_dia } from '@prisma/client';
import { ClienteDevido, ItemProdutoDia, MotivoFora } from './produtos-dia';
import { PrismaService } from '../prisma/prisma.service';
import { ExcecaoItem, FaixaVolume, RegraFaixa, REGUA_PADRAO, VOLUME_PADRAO } from './regua';
import { PROMOCAO_PORTAL } from './promocao-portal';
import { foraDaBolsa, type TipoOferta } from '../oferta/oferta';

/* =============================================================================
   ORÇAMENTO — persistência no Postgres da intranet.
   -----------------------------------------------------------------------------
   Régua e exceções (leitura), o orçamento em si (escrita), os grupos de
   similares da análise de estoque (com_relacionamento_itens — a fonte dos
   EQUIVALENTES) e os pares "vendem juntos" apurados no BI.
   ============================================================================= */

/** Filtros da lista de orçamentos (GET /orcamento); `de`/`ate` em YYYY-MM-DD, já validados no controller. */
export type FiltroListaOrcamento = {
  rep_codigo?: number;
  cli_codigo?: number;
  status?: string;
  page?: number;
  pageSize?: number;
  de?: string;
  ate?: string;
  numero?: number;
  produto?: string;
  flag?: 'SEM_CELTA' | 'ACIMA_ALCADA' | 'AGUARDANDO' | 'RETORNO_HOJE';
};

/**
 * Uma substituição a gravar. Chaves do funil: nº do Celta positivo, nº da intranet negativo.
 * `orcamento_id` + `status_anterior` existem quando o substituído está na intranet.
 */
export type MarcaSubstituido = {
  orcamento: number;
  orcamento_id?: string | null;
  status_anterior?: string | null;
  substituto: number;
  substituto_id?: string | null;
};

const n = (v: unknown): number => (v == null ? 0 : Number(v));
const nn = (v: unknown): number | null => (v == null ? null : Number(v));
/** Início e fim (exclusivo) do dia de HOJE em Cuiabá (UTC−4, sem horário de verão), como instantes UTC. */
const diaCuiaba = (): [Date, Date] => {
  const desloc = 4 * 60 * 60_000;
  const local = Date.now() - desloc;
  const inicio = Math.floor(local / 86_400_000) * 86_400_000 + desloc;
  return [new Date(inicio), new Date(inicio + 86_400_000)];
};
/** Hoje como coluna DATE (meia-noite UTC do dia local): o Prisma grava só a data. */
const hojeData = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
};
/** Hoje em Cuiabá como YYYY-MM-DD, independente do fuso do servidor. */
export const hojeCuiabaYmd = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Cuiaba' });
/** Hoje em Cuiabá como coluna DATE (meia-noite UTC), para comparar com `retorno_em`. */
export const hojeRetorno = () => new Date(hojeCuiabaYmd() + 'T00:00:00Z');

/** Linha gravada de produtos do dia: o item calculado mais a apuração e a origem. */
export interface ItemProdutoDiaRow extends ItemProdutoDia {
  id: number;
  data: string;
  vendida_qtd: number | null;
  vendida_valor: number | null;
  apurado_em: Date | null;
  gerado_em: Date;
  gerado_por: string | null;
}

export interface GiroItem {
  pro_codigo: number;
  curva_abc: string | null;
  categoria_saldo_atual: string | null;
  tempo_medio_saldo_atual: number | null;
  tendencia_label: string | null;
  group_id: string | null;
  grupo_chave: string | null;
  /** demanda média diária de todos os canais e ponto de pedido (produtos do dia) */
  demanda_media_dia: number | null;
  estoque_min_sugerido: number | null;
  /** unidades 12 m por canal e venda perdida — análise da aprovação */
  qtd_varejo_12m: number | null;
  qtd_atacado_12m: number | null;
  venda_perdida_12m: number | null;
}

/** Uma chegada prevista de um produto: pedido de compra em aberto, com a data e de onde ela veio. */
export interface ChegadaPrevista {
  pro_codigo: number;
  descricao: string | null;
  marca: string | null;
  /** nº do pedido de compra (pedido_cotacao) */
  pedido: number;
  status: string | null;
  quantidade: number;
  /** YYYY-MM-DD */
  data: string;
  /** RASTREIO = CT-e da carga em trânsito; PEDIDO = previsão informada pelo compras */
  origem: 'RASTREIO' | 'PEDIDO';
  /** último evento do rastreio SSW, quando há */
  ult_evento: string | null;
}

@Injectable()
export class OrcamentoPrismaRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Meta do vendedor no mês comissional (ven_meta_vendedor é gravada pelo mês comissional); sem linha → null. */
  async metaVendedor(rep: number, ano: number, mes: number): Promise<number | null> {
    const r = await this.prisma.ven_meta_vendedor.findUnique({ where: { rep_codigo_ano_mes: { rep_codigo: rep, ano, mes } } });
    return r ? Number(r.valor_meta) : null;
  }

  /* ---------------------------------------------- fechamento mensal da bolsa */

  /** Linha do vendedor no mês comissional (saldo inicial e, se fechado, o fechamento). */
  bolsaMes(rep: number, ano: number, mes: number) {
    return this.prisma.ven_bolsa_mes.findUnique({ where: { rep_codigo_ano_mes: { rep_codigo: rep, ano, mes } } });
  }

  /** Linhas do mês comissional (todas ou só de `rep`). */
  bolsaMesDoPeriodo(ano: number, mes: number, rep?: number) {
    return this.prisma.ven_bolsa_mes.findMany({ where: { ano, mes, ...(rep != null ? { rep_codigo: rep } : {}) }, orderBy: { rep_codigo: 'asc' } });
  }

  /**
   * Grava o fechamento do mês (recalcula se já havia) e a reserva como saldo inicial do mês
   * seguinte, juntos. `saldo_inicial` é o que já estava na linha (veio do fechamento anterior).
   */
  gravarFechamentoBolsa(
    f: { rep_codigo: number; ano: number; mes: number; saldo_inicial: number; gerado: number; saldo_final: number; reserva: number; meta: number | null; atingimento: number | null; premio_pct: number; premio_base: number; premio: number; piso: number; fechado_por: string },
    seguinte: { ano: number; mes: number },
  ) {
    const agora = new Date();
    const { rep_codigo, ano, mes, ...valores } = f;
    const dados = { ...valores, fechado_em: agora, updated_at: agora };
    return this.prisma.$transaction([
      this.prisma.ven_bolsa_mes.upsert({
        where: { rep_codigo_ano_mes: { rep_codigo, ano, mes } },
        create: { rep_codigo, ano, mes, ...dados },
        update: dados,
      }),
      this.prisma.ven_bolsa_mes.upsert({
        where: { rep_codigo_ano_mes: { rep_codigo, ano: seguinte.ano, mes: seguinte.mes } },
        create: { rep_codigo, ano: seguinte.ano, mes: seguinte.mes, saldo_inicial: f.reserva },
        update: { saldo_inicial: f.reserva, updated_at: agora },
      }),
    ]);
  }

  /* ------------------------------------------------------------- régua */

  /** Régua vigente; sem linhas no banco, a régua padrão do código. */
  async regua(): Promise<RegraFaixa[]> {
    const rows = await this.prisma.ven_regua_atacado.findMany({ where: { ativo: true } });
    if (!rows.length) return REGUA_PADRAO;
    return rows.map((r) => ({
      classe: r.classe as RegraFaixa['classe'],
      faixa: r.faixa as RegraFaixa['faixa'],
      markup: Number(r.markup),
      desc_max: Number(r.desc_max),
    }));
  }

  /** Escala de desconto por volume; sem linhas no banco, a escala padrão do código. */
  async volume(): Promise<FaixaVolume[]> {
    const rows = await this.prisma.ven_regua_volume.findMany({ where: { ativo: true }, orderBy: { qtd_min: 'asc' } });
    if (!rows.length) return VOLUME_PADRAO;
    return rows.map((r) => ({ qtd_min: r.qtd_min, fracao: Number(r.fracao) }));
  }

  async excecoes(codigos: number[]): Promise<Map<number, ExcecaoItem>> {
    const saida = new Map<number, ExcecaoItem>();
    if (!codigos.length) return saida;
    const hoje = new Date();
    const rows = await this.prisma.ven_regua_item_excecao.findMany({
      where: {
        pro_codigo: { in: codigos },
        OR: [{ vigente_ate: null }, { vigente_ate: { gte: hoje } }],
      },
    });
    for (const r of rows) {
      saida.set(r.pro_codigo, {
        classe: r.classe as ExcecaoItem['classe'],
        desc_max: nn(r.desc_max),
        motivo: r.motivo,
      });
    }
    return saida;
  }

  async listarExcecoes() {
    const rows = await this.prisma.ven_regua_item_excecao.findMany({ orderBy: { updated_at: 'desc' } });
    return rows.map((r) => ({ ...r, desc_max: nn(r.desc_max) }));
  }

  async salvarExcecao(
    proCodigo: number,
    dto: { classe: 'EXCLUSIVO' | 'OPORTUNIDADE'; desc_max?: number | null; motivo?: string; vigente_ate?: string | null; criado_por?: string; remover?: boolean },
  ) {
    if (dto.remover) {
      await this.prisma.ven_regua_item_excecao.deleteMany({ where: { pro_codigo: proCodigo } });
      return { pro_codigo: proCodigo, removido: true };
    }
    const data = {
      classe: dto.classe,
      desc_max: dto.desc_max ?? null,
      motivo: dto.motivo ?? null,
      vigente_ate: dto.vigente_ate ? new Date(`${dto.vigente_ate}T00:00:00`) : null,
      criado_por: dto.criado_por ?? null,
    };
    const r = await this.prisma.ven_regua_item_excecao.upsert({
      where: { pro_codigo: proCodigo },
      create: { pro_codigo: proCodigo, ...data },
      update: data,
    });
    return { ...r, desc_max: nn(r.desc_max) };
  }

  /* --------------------------------------------- compra de oportunidade */

  private mapOportunidade(r: ven_bolsa_oportunidade) {
    return {
      id: r.id,
      pro_codigo: r.pro_codigo,
      descricao: r.descricao,
      nfe: r.nfe,
      nota_fiscal: r.nota_fiscal,
      for_codigo: r.for_codigo,
      for_nome: r.for_nome,
      quantidade: Number(r.quantidade),
      custo_nota: nn(r.custo_nota),
      custo: Number(r.custo),
      preco_tabela: Number(r.preco_tabela),
      piso: Number(r.piso),
      pct_vendedor: Number(r.pct_vendedor),
      custo_bolsa: Number(r.custo_bolsa),
      vigente_de: r.vigente_de,
      vendida: Number(r.vendida),
      apurado_em: r.apurado_em,
      encerrado_em: r.encerrado_em,
      criado_por: r.criado_por,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  /** Lotes vigentes dos produtos (um por produto): o custo que a bolsa usa hoje. */
  async oportunidadesVigentes(codigos: number[]) {
    const saida = new Map<number, ReturnType<OrcamentoPrismaRepository['mapOportunidade']>>();
    if (!codigos.length) return saida;
    const rows = await this.prisma.ven_bolsa_oportunidade.findMany({ where: { pro_codigo: { in: codigos }, encerrado_em: null } });
    for (const r of rows) saida.set(r.pro_codigo, this.mapOportunidade(r));
    return saida;
  }

  async oportunidadesAbertas() {
    const rows = await this.prisma.ven_bolsa_oportunidade.findMany({ where: { encerrado_em: null } });
    return rows.map((r) => this.mapOportunidade(r));
  }

  /** Lotes que cobrem alguma venda a partir de `desde` (vigentes ou encerrados depois dela) — a bolsa do mês. */
  async oportunidadesDesde(desde: Date) {
    const rows = await this.prisma.ven_bolsa_oportunidade.findMany({
      where: { OR: [{ encerrado_em: null }, { encerrado_em: { gte: desde } }] },
      select: { pro_codigo: true, custo_bolsa: true, vigente_de: true, encerrado_em: true },
    });
    return rows.map((r) => ({ pro_codigo: r.pro_codigo, custo_bolsa: Number(r.custo_bolsa), vigente_de: r.vigente_de, encerrado_em: r.encerrado_em }));
  }

  async listarOportunidades() {
    const rows = await this.prisma.ven_bolsa_oportunidade.findMany({ orderBy: { updated_at: 'desc' }, take: 300 });
    return rows.map((r) => this.mapOportunidade(r)).sort((a, b) => Number(!!a.encerrado_em) - Number(!!b.encerrado_em));
  }

  async oportunidade(id: number) {
    const r = await this.prisma.ven_bolsa_oportunidade.findUnique({ where: { id } });
    return r ? this.mapOportunidade(r) : null;
  }

  /** Um registro por lote: o lote aberto do mesmo produto encerra hoje (vendas de hoje já vão para o novo). */
  async registrarOportunidades(
    linhas: Array<{
      pro_codigo: number; descricao: string | null; nfe: number | null; nota_fiscal: number | null; for_codigo: number | null; for_nome: string | null;
      quantidade: number; custo_nota: number | null; custo: number; preco_tabela: number; piso: number; pct_vendedor: number; custo_bolsa: number; criado_por: string | null;
    }>,
  ) {
    const hoje = hojeData();
    const criados = await this.prisma.$transaction(async (tx) => {
      const out: ven_bolsa_oportunidade[] = [];
      for (const l of linhas) {
        await tx.ven_bolsa_oportunidade.updateMany({ where: { pro_codigo: l.pro_codigo, encerrado_em: null }, data: { encerrado_em: hoje, updated_at: new Date() } });
        out.push(await tx.ven_bolsa_oportunidade.create({ data: { ...l, vigente_de: hoje } }));
      }
      return out;
    });
    return criados.map((r) => this.mapOportunidade(r));
  }

  async alterarOportunidade(id: number, data: { pct_vendedor?: number; custo_bolsa?: number; encerrado_em?: Date | null }) {
    const r = await this.prisma.ven_bolsa_oportunidade.update({ where: { id }, data: { ...data, updated_at: new Date() } });
    return this.mapOportunidade(r);
  }

  /** Grava a apuração das vendidas; o lote que chegou à quantidade encerra hoje. */
  async apurarOportunidades(rows: Array<{ id: number; vendida: number; encerrar: boolean }>) {
    if (!rows.length) return;
    const agora = new Date(), hoje = hojeData();
    await this.prisma.$transaction(
      rows.map((r) =>
        this.prisma.ven_bolsa_oportunidade.update({
          where: { id: r.id },
          data: { vendida: r.vendida, apurado_em: agora, ...(r.encerrar ? { encerrado_em: hoje } : {}), updated_at: agora },
        }),
      ),
    );
  }

  /* ------------------------------------------------ equivalentes e giro */

  /**
   * EQUIVALENTES = mesmo grupo de similares da análise de estoque, com a MESMA
   * regra que o worker usa para consolidar demanda: mesma descrição + mesma
   * linha de marca (com_fifo_completo da última execução: group_id, pro_descricao,
   * marca_linha). Só o group_id não basta: grupos mesclados à mão viraram
   * "grupões" (o do para-brisa AMAROK 17 tem 46 vidros de veículos diferentes),
   * e sem o filtro de descrição a tela oferecia HILUX como substituto de AMAROK.
   */
  async equivalentes(proCodigo: number): Promise<number[]> {
    const rows = await this.prisma.$queryRaw<Array<{ pro_codigo: string }>>`
      WITH ult AS (SELECT MAX(data_processamento) AS d FROM com_fifo_completo),
      eu AS (
        SELECT f.group_id, UPPER(TRIM(f.pro_descricao)) AS descr, COALESCE(f.marca_linha, 2) AS linha
        FROM com_fifo_completo f, ult WHERE f.pro_codigo = ${String(proCodigo)} AND f.data_processamento = ult.d
      )
      SELECT f.pro_codigo
      FROM com_fifo_completo f, ult, eu
      WHERE f.data_processamento = ult.d
        AND f.group_id = eu.group_id
        AND UPPER(TRIM(f.pro_descricao)) = eu.descr
        AND COALESCE(f.marca_linha, 2) = eu.linha
        AND f.pro_codigo <> ${String(proCodigo)}
    `;
    return rows.map((r) => Number(r.pro_codigo)).filter((c) => Number.isFinite(c));
  }

  /**
   * Grupo de similares de cada código (mesma regra de `equivalentes`) e todos
   * os membros desses grupos, numa consulta só — para a pesquisa mostrar o
   * principal com os similares encadeados abaixo. `chave` identifica o grupo.
   */
  async gruposDe(codigos: number[]): Promise<Array<{ pro_codigo: number; chave: string }>> {
    if (!codigos.length) return [];
    const rows = await this.prisma.$queryRaw<Array<{ pro_codigo: string; chave: string }>>`
      WITH ult AS (SELECT MAX(data_processamento) AS d FROM com_fifo_completo),
      eu AS (
        SELECT DISTINCT f.group_id, UPPER(TRIM(f.pro_descricao)) AS descr, COALESCE(f.marca_linha, 2) AS linha
        FROM com_fifo_completo f
        JOIN ult ON f.data_processamento = ult.d
        WHERE f.pro_codigo IN (${Prisma.join(codigos.map(String))})
      )
      SELECT f.pro_codigo, (eu.group_id || '|' || eu.descr || '|' || eu.linha) AS chave
      FROM com_fifo_completo f
      JOIN ult ON f.data_processamento = ult.d
      JOIN eu ON eu.group_id = f.group_id
             AND UPPER(TRIM(f.pro_descricao)) = eu.descr
             AND COALESCE(f.marca_linha, 2) = eu.linha
    `;
    // Junção explícita em todas as fontes: com "FROM f, ult JOIN eu ON ... f.x" o Postgres
    // não enxerga `f` dentro do ON (invalid reference to FROM-clause entry) e a pesquisa
    // devolvia tudo como grupo de um só.
    return rows.map((r) => ({ pro_codigo: Number(r.pro_codigo), chave: r.chave })).filter((r) => Number.isFinite(r.pro_codigo));
  }

  /** Quais destes códigos têm ao menos um equivalente (mesma regra de `equivalentes`). */
  async temGrupo(codigos: number[]): Promise<Set<number>> {
    if (!codigos.length) return new Set();
    const rows = await this.prisma.$queryRaw<Array<{ pro_codigo: string }>>`
      WITH ult AS (SELECT MAX(data_processamento) AS d FROM com_fifo_completo)
      SELECT a.pro_codigo
      FROM com_fifo_completo a, ult
      WHERE a.data_processamento = ult.d
        AND a.pro_codigo IN (${Prisma.join(codigos.map(String))})
        AND EXISTS (
          SELECT 1 FROM com_fifo_completo b
          WHERE b.data_processamento = ult.d
            AND b.group_id = a.group_id
            AND b.pro_codigo <> a.pro_codigo
            AND UPPER(TRIM(b.pro_descricao)) = UPPER(TRIM(a.pro_descricao))
            AND COALESCE(b.marca_linha, 2) = COALESCE(a.marca_linha, 2)
        )
    `;
    return new Set(rows.map((r) => Number(r.pro_codigo)));
  }

  /**
   * Previsão de chegada dos produtos em pedido de compra ainda não entregue — o que o
   * vendedor responde quando o item está sem saldo. Por item de pedido, a data vem:
   *   1. do CT-e da NF vinculada que traz o produto, enquanto a carga está em trânsito
   *      (previsão gravada pelo rastreio SSW; sem ela, a previsão de entrega do próprio CT-e);
   *   2. senão, da previsão de chegada que o compras pôs no pedido.
   * Pedido "Entregue parcialmente" só entra pelo caminho 1: sem carga em trânsito não dá
   * para saber se aquele item já chegou. Data vencida há mais de 30 dias é descartada
   * (pedido velho que ninguém encerrou). Ficam de fora o item marcado `nao_atendido` e o
   * pedido ainda em análise (não foi comprado: prometer a data dele seria chute).
   */
  async chegadasPrevistas(codigos: number[]): Promise<ChegadaPrevista[]> {
    if (!codigos.length) return [];
    const rows = await this.prisma.$queryRaw<
      Array<{ pro_codigo: number; descricao: string | null; marca: string | null; pedido: number; status: string | null; quantidade: unknown; data: string; origem: string; ult_evento: string | null }>
    >`
      SELECT x.pro_codigo, x.descricao, x.marca, x.pedido, x.status, x.quantidade,
             COALESCE(x.prev_cte, x.prev_pedido) AS data,
             CASE WHEN x.prev_cte IS NOT NULL THEN 'RASTREIO' ELSE 'PEDIDO' END AS origem,
             x.ult_evento
      FROM (
        SELECT i.pro_codigo, i.pro_descricao AS descricao, i.mar_descricao AS marca, p.pedido_cotacao AS pedido, p.status, i.quantidade,
               to_char(p.previsao_chegada AT TIME ZONE 'America/Cuiaba', 'YYYY-MM-DD') AS prev_pedido,
               r.prev AS prev_cte, r.ult_evento
        FROM com_pedido_itens i
        JOIN com_pedido p ON p.id = i.pedido_id
        LEFT JOIN LATERAL (
          SELECT MIN(COALESCE(to_char(c.rastreio_previsao, 'YYYY-MM-DD'), NULLIF(LEFT(c.dados_json->>'prevEntrega', 10), ''))) AS prev,
                 MAX(c.rastreio_ult_evento) AS ult_evento
          FROM com_pedido_nfe_vinculo v
          JOIN com_pedido_nfe_vinculo_item vi ON vi.vinculo_id = v.id AND vi.pro_codigo = i.pro_codigo
          JOIN com_cte_documento c ON c.dados_json->'documentosNFe' @> to_jsonb(v.chave_nfe::text)
          WHERE v.pedido_id = p.id AND v.confirmado AND NOT v.rejeitado
            AND c.rastreio_entregue_em IS NULL AND c.status <> 'LANCADA'
        ) r ON true
        WHERE i.pro_codigo IN (${Prisma.join(codigos)})
          AND i.quantidade > 0
          AND COALESCE(i.status_item, '') <> 'nao_atendido'
          AND COALESCE(p.status, '') NOT IN ('Entregue', 'Cancelado', 'Aguardando analise')
      ) x
      WHERE COALESCE(x.prev_cte, CASE WHEN x.status = 'Entregue parcialmente' THEN NULL ELSE x.prev_pedido END) IS NOT NULL
        AND COALESCE(x.prev_cte, x.prev_pedido) >= to_char(now() - interval '30 days', 'YYYY-MM-DD')
      ORDER BY x.pro_codigo, 7
    `;
    return rows.map((r) => ({
      pro_codigo: Number(r.pro_codigo),
      descricao: r.descricao,
      marca: r.marca,
      pedido: Number(r.pedido),
      status: r.status,
      quantidade: Number(r.quantidade),
      data: r.data,
      origem: r.origem === 'RASTREIO' ? 'RASTREIO' : 'PEDIDO',
      ult_evento: r.ult_evento,
    }));
  }

  /**
   * Itens de NF de compra JÁ LANÇADA na empresa fiscal (`com_nfe_conciliacao.status_erp`),
   * vinculada a pedido e com o produto — candidatos a "aguardando liberação": a nota entra
   * na empresa 1 quando chega, mas só vai para a empresa 3 (onde está o saldo de venda) quando
   * a conferência do recebimento termina. Quem decide se já foi é o ERP (ver o serviço).
   * Janela de 45 dias pela entrada: nota mais velha que isso sem ir para a 3 é caso de cadastro.
   */
  async itensDeNfLancada(codigos: number[]): Promise<Array<{ pro_codigo: number; chave_nfe: string; pedido: number; quantidade: number; dt_entrada: string | null }>> {
    if (!codigos.length) return [];
    const rows = await this.prisma.$queryRaw<Array<{ pro_codigo: number; chave_nfe: string; pedido: number; quantidade: unknown; dt_entrada: string | null }>>`
      SELECT vi.pro_codigo, v.chave_nfe, p.pedido_cotacao AS pedido,
             SUM(COALESCE(vi.quantidade_alocada, vi.quantidade_xml, 0)) AS quantidade,
             to_char(n.dt_entrada, 'YYYY-MM-DD') AS dt_entrada
      FROM com_pedido_nfe_vinculo v
      JOIN com_pedido_nfe_vinculo_item vi ON vi.vinculo_id = v.id
      JOIN com_pedido p ON p.id = v.pedido_id
      JOIN com_nfe_conciliacao n ON n.chave_nfe = v.chave_nfe
      WHERE vi.pro_codigo IN (${Prisma.join(codigos)})
        AND v.confirmado AND NOT v.rejeitado
        AND n.status_erp = 'LANCADA'
        AND COALESCE(n.dt_entrada, n.updated_at) >= now() - interval '45 days'
      GROUP BY vi.pro_codigo, v.chave_nfe, p.pedido_cotacao, n.dt_entrada
    `;
    return rows.map((r) => ({ pro_codigo: Number(r.pro_codigo), chave_nfe: r.chave_nfe, pedido: Number(r.pedido), quantidade: Number(r.quantidade), dt_entrada: r.dt_entrada }));
  }

  /** Curva, situação do saldo e tendência (última execução da análise de estoque). */
  async giro(codigos: number[]): Promise<Map<number, GiroItem>> {
    const saida = new Map<number, GiroItem>();
    if (!codigos.length) return saida;
    const rows = await this.prisma.$queryRaw<any[]>`
      SELECT f.pro_codigo, f.curva_abc, f.categoria_saldo_atual, f.tempo_medio_saldo_atual,
             f.tendencia_label, f.group_id, f.grupo_chave, f.demanda_media_dia, f.estoque_min_sugerido,
             f.qtd_varejo_12m, f.qtd_atacado_12m, f.venda_perdida_12m
      FROM com_fifo_completo f
      WHERE f.pro_codigo IN (${Prisma.join(codigos.map(String))})
        AND f.data_processamento = (SELECT MAX(data_processamento) FROM com_fifo_completo)
    `;
    for (const r of rows) {
      saida.set(Number(r.pro_codigo), {
        pro_codigo: Number(r.pro_codigo),
        curva_abc: r.curva_abc ?? null,
        categoria_saldo_atual: r.categoria_saldo_atual ?? null,
        tempo_medio_saldo_atual: nn(r.tempo_medio_saldo_atual),
        tendencia_label: r.tendencia_label ?? null,
        group_id: r.group_id ?? null,
        grupo_chave: r.grupo_chave ?? null,
        demanda_media_dia: nn(r.demanda_media_dia),
        estoque_min_sugerido: nn(r.estoque_min_sugerido),
        qtd_varejo_12m: nn(r.qtd_varejo_12m),
        qtd_atacado_12m: nn(r.qtd_atacado_12m),
        venda_perdida_12m: nn(r.venda_perdida_12m),
      });
    }
    return saida;
  }

  /* ------------------------------------------------------ produtos do dia */

  private mapProdutoDia(r: ven_produto_dia): ItemProdutoDiaRow {
    return {
      id: r.id,
      data: r.data.toISOString().slice(0, 10),
      posicao: r.posicao,
      lote_id: r.lote_id,
      pro_codigo: r.pro_codigo,
      descricao: r.descricao,
      grupo_chave: r.grupo_chave,
      chave_item: r.chave_item,
      bolsa_unidade: Number(r.bolsa_unidade),
      giro_dia: Number(r.giro_dia),
      demanda_clientes: Number(r.demanda_clientes),
      demanda_esperada: Number(r.demanda_esperada),
      score: Number(r.score),
      estoque_considerado: Number(r.estoque_considerado),
      estoque_disponivel: nn(r.estoque_disponivel),
      restante_lote: Number(r.restante_lote),
      cobertura_dias: r.cobertura_dias,
      estoque_min: nn(r.estoque_min),
      clientes: (r.clientes as unknown as ClienteDevido[]) ?? [],
      clientes_total: r.clientes_total,
      motivo_fora: (r.motivo_fora as MotivoFora | null) ?? null,
      vendida_qtd: nn(r.vendida_qtd),
      vendida_valor: nn(r.vendida_valor),
      apurado_em: r.apurado_em,
      gerado_em: r.gerado_em,
      gerado_por: r.gerado_por,
    };
  }

  /** Troca a lista do dia (itens + lotes de fora) numa transação: regenerar não duplica. */
  async salvarProdutosDia(data: string, itens: ItemProdutoDia[], geradoPor: string | null) {
    const dia = new Date(`${data}T00:00:00Z`);
    const agora = new Date();
    await this.prisma.$transaction([
      this.prisma.ven_produto_dia.deleteMany({ where: { data: dia } }),
      this.prisma.ven_produto_dia.createMany({
        data: itens.map((i) => ({
          data: dia,
          posicao: i.posicao,
          lote_id: i.lote_id,
          pro_codigo: i.pro_codigo,
          descricao: i.descricao,
          grupo_chave: i.grupo_chave,
          chave_item: i.chave_item,
          bolsa_unidade: i.bolsa_unidade,
          giro_dia: i.giro_dia,
          demanda_clientes: i.demanda_clientes,
          demanda_esperada: i.demanda_esperada,
          score: i.score,
          estoque_considerado: i.estoque_considerado,
          estoque_disponivel: i.estoque_disponivel,
          restante_lote: i.restante_lote,
          cobertura_dias: i.cobertura_dias,
          estoque_min: i.estoque_min,
          clientes: i.clientes as unknown as Prisma.InputJsonValue,
          clientes_total: i.clientes_total,
          motivo_fora: i.motivo_fora,
          gerado_em: agora,
          gerado_por: geradoPor,
        })),
      }),
    ]);
  }

  async produtosDia(data: string): Promise<ItemProdutoDiaRow[]> {
    const rows = await this.prisma.ven_produto_dia.findMany({
      where: { data: new Date(`${data}T00:00:00Z`) },
      orderBy: [{ posicao: { sort: 'asc', nulls: 'last' } }, { score: 'desc' }],
    });
    return rows.map((r) => this.mapProdutoDia(r));
  }

  /** Dias com lista gerada, mais recente primeiro. */
  async datasProdutosDia(limite = 60): Promise<string[]> {
    const rows = await this.prisma.ven_produto_dia.groupBy({ by: ['data'], orderBy: { data: 'desc' }, take: limite });
    return rows.map((r) => r.data.toISOString().slice(0, 10));
  }

  /** Listas anteriores a `antesDe` ainda sem apuração (normalmente só a de ontem). */
  async produtosDiaSemApuracao(antesDe: string): Promise<ItemProdutoDiaRow[]> {
    const rows = await this.prisma.ven_produto_dia.findMany({
      where: { data: { lt: new Date(`${antesDe}T00:00:00Z`) }, apurado_em: null, posicao: { not: null } },
    });
    return rows.map((r) => this.mapProdutoDia(r));
  }

  async apurarProdutosDia(rows: Array<{ id: number; vendida_qtd: number; vendida_valor: number }>) {
    if (!rows.length) return;
    const agora = new Date();
    await this.prisma.$transaction(
      rows.map((r) => this.prisma.ven_produto_dia.update({ where: { id: r.id }, data: { vendida_qtd: r.vendida_qtd, vendida_valor: r.vendida_valor, apurado_em: agora } })),
    );
  }

  /* ------------------------------------------------------ vendem juntos */

  async relacionados(proCodigo: number, limite = 8) {
    const rows = await this.prisma.ven_produto_relacionado.findMany({
      where: { pro_codigo: proCodigo },
      orderBy: [{ juntos: 'desc' }, { suporte_pct: 'desc' }],
      take: limite,
    });
    return rows.map((r) => ({
      pro_codigo: r.pro_relacionado,
      juntos: r.juntos,
      base: r.base,
      suporte_pct: Number(r.suporte_pct),
      calculado_em: r.calculado_em,
    }));
  }

  /** Troca a tabela inteira pela apuração nova, numa transação. */
  async gravarRelacionados(
    pares: Array<{ pro_codigo: number; pro_relacionado: number; juntos: number; base: number; suporte_pct: number }>,
  ): Promise<number> {
    await this.prisma.$transaction(async (tx) => {
      await tx.ven_produto_relacionado.deleteMany({});
      for (let i = 0; i < pares.length; i += 2000) {
        await tx.ven_produto_relacionado.createMany({ data: pares.slice(i, i + 2000) });
      }
    });
    return pares.length;
  }

  /** Vendem juntos no nível do SUBGRUPO (o que sai junto com qualquer item dele). */
  async relacionadosSubgrupo(subgrpCodigo: number, limite = 15) {
    const rows = await this.prisma.ven_subgrupo_relacionado.findMany({
      where: { subgrp_codigo: subgrpCodigo },
      orderBy: [{ juntos: 'desc' }, { suporte_pct: 'desc' }],
      take: limite,
    });
    return rows.map((r) => ({
      pro_codigo: r.pro_relacionado,
      juntos: r.juntos,
      base: r.base,
      suporte_pct: Number(r.suporte_pct),
      calculado_em: r.calculado_em,
    }));
  }

  async gravarRelacionadosSubgrupo(
    pares: Array<{ subgrp_codigo: number; pro_relacionado: number; juntos: number; base: number; suporte_pct: number }>,
  ): Promise<number> {
    await this.prisma.$transaction(async (tx) => {
      await tx.ven_subgrupo_relacionado.deleteMany({});
      for (let i = 0; i < pares.length; i += 2000) {
        await tx.ven_subgrupo_relacionado.createMany({ data: pares.slice(i, i + 2000) });
      }
    });
    return pares.length;
  }

  async relacionadosCalculadoEm(): Promise<Date | null> {
    const r = await this.prisma.ven_produto_relacionado.findFirst({ orderBy: { calculado_em: 'desc' } });
    return r?.calculado_em ?? null;
  }

  /** Orçamentos do Celta que já têm motivo de perda registrado (CRM fase 1). */
  async celtaComDesfecho(orcamentos: number[]): Promise<Set<number>> {
    if (!orcamentos.length) return new Set();
    const rows = await this.prisma.ven_orcamento_desfecho.findMany({
      where: { empresa: 3, orcamento: { in: orcamentos } },
      select: { orcamento: true },
    });
    return new Set(rows.map((r) => r.orcamento));
  }

  /* ----------------------------------------------------------- orçamento */

  private mapItem(i: any) {
    return {
      id: i.id,
      item: i.item,
      pro_codigo: i.pro_codigo,
      descricao: i.descricao,
      referencia: i.referencia,
      unidade: i.unidade,
      quantidade: n(i.quantidade),
      preco_tabela: n(i.preco_tabela),
      tabela_coluna: i.tabela_coluna,
      preco_unit: n(i.preco_unit),
      desc_pct: n(i.desc_pct),
      preco_base: nn(i.preco_base),
      desc_base_pct: nn(i.desc_base_pct),
      total: n(i.total),
      custo_ref: nn(i.custo_ref),
      icms_st: n(i.icms_st),
      difal: n(i.difal),
      difal_pct: nn(i.difal_pct),
      classe: i.classe,
      mix: i.mix,
      faixa: i.faixa,
      markup_regua: nn(i.markup_regua),
      desc_max_pct: nn(i.desc_max_pct),
      preco_minimo: nn(i.preco_minimo),
      acima_alcada: !!i.acima_alcada,
      estoque_disponivel: nn(i.estoque_disponivel),
      substituto_de: i.substituto_de,
      observacao: i.observacao,
      promocao_codigo: i.promocao_codigo ?? null,
      promocao_fim: i.promocao_fim ? new Date(i.promocao_fim).toISOString().slice(0, 10) : null,
      qtd_encomenda: n(i.qtd_encomenda),
      fora_promocao: !!i.fora_promocao,
      pedir_ajuste: !!i.pedir_ajuste,
      oferta_item_id: (i.oferta_item_id ?? null) as number | null,
      oferta_tipo: (i.oferta_tipo ?? null) as TipoOferta | null,
    };
  }

  private mapAjuste(a: any) {
    const assumido = n(a.assumido_unit), qtd = n(a.quantidade);
    return {
      pro_codigo: a.pro_codigo as number,
      quantidade: qtd,
      assumido_unit: assumido,
      // R$ da linha que AINDA sai da bolsa (o que foi digitado): negativo + o que a empresa assume
      valor: round2(Math.min(0, n(a.negativo_linha) + assumido * qtd)),
      negativo_linha: n(a.negativo_linha),
      motivo: a.motivo as string,
      justificativa: a.justificativa as string,
      ajustado_por: (a.ajustado_por ?? null) as string | null,
      ajustado_em: (a.updated_at ?? a.created_at) as Date,
    };
  }

  mapOrcamento(o: any) {
    return {
      id: o.id,
      numero: o.numero,
      empresa: o.empresa,
      cli_codigo: o.cli_codigo,
      cli_nome: o.cli_nome,
      tabela_preco: o.tabela_preco,
      rep_codigo: o.rep_codigo,
      rep_nome: o.rep_nome,
      status: o.status,
      validade: o.validade ? new Date(o.validade).toISOString().slice(0, 10) : null,
      retorno_em: o.retorno_em ? new Date(o.retorno_em).toISOString().slice(0, 10) : null,
      // adiado com retorno agendado para hoje: a lista e o editor destacam
      retorno_hoje: o.status === 'ADIADO' && !!o.retorno_em && new Date(o.retorno_em).toISOString().slice(0, 10) === hojeCuiabaYmd(),
      observacao: o.observacao,
      cp_codigo: o.cp_codigo ?? null,
      cp_descricao: o.cp_descricao ?? null,
      fp_codigo: o.fp_codigo ?? null,
      fp_descricao: o.fp_descricao ?? null,
      subtotal: n(o.subtotal),
      desconto_total: n(o.desconto_total),
      // o que o cliente vê (Σ preço base); orçamento anterior à coluna cai no interno
      subtotal_cliente: o.subtotal_cliente != null ? n(o.subtotal_cliente) : n(o.subtotal),
      desconto_cliente: o.desconto_cliente != null ? n(o.desconto_cliente) : n(o.desconto_total),
      total: n(o.total),
      desc_pct: n(o.desc_pct),
      // imposto fora do estado: ST e DIFAL (despesa acessória) vão ao cliente — total_cliente soma os dois
      presencial: !!o.presencial,
      meia_nota: !!o.meia_nota,
      tributacao: o.tributacao ?? null,
      icms_st: n(o.icms_st),
      difal: n(o.difal),
      total_cliente: round2(n(o.total) + n(o.icms_st) + n(o.difal)),
      acima_alcada: !!o.acima_alcada,
      bolsa_pct_antes: nn(o.bolsa_pct_antes),
      bolsa_pct_depois: nn(o.bolsa_pct_depois),
      // bolsa congelada no desfecho FECHADO (nula nos fechados antes de 02/10/2026)
      piso_bolsa: nn(o.piso_bolsa),
      bolsa_orcamento: nn(o.bolsa_orcamento),
      aprovado_por: o.aprovado_por,
      aprovado_em: o.aprovado_em,
      aprovado_codigo: o.aprovado_codigo ?? null,
      aprovado_por_ajuste: !!o.aprovado_por_ajuste,
      // devolução da gerência ao vendedor; o reenvio limpa
      devolvido_por: o.devolvido_por ?? null,
      devolvido_em: o.devolvido_em ?? null,
      devolvido_motivo: o.devolvido_motivo ?? null,
      enviado_em: o.enviado_em,
      desfecho_em: o.desfecho_em,
      desfecho_motivo: o.desfecho_motivo,
      desfecho_ref: o.desfecho_ref,
      celta_orcamento: o.celta_orcamento ?? null,
      celta_importado_em: o.celta_importado_em ?? null,
      usuario_id: o.usuario_id,
      usuario_nome: o.usuario_nome,
      created_at: o.created_at,
      updated_at: o.updated_at,
      comparado: o.comparado ?? null,
      // null = sem divergência detectada · false = divergente aguardando gerência · true = liberado
      liberadogerencia: o.liberadogerencia ?? null,
      // marca de substituído (ven_orcamento_substituido), preenchida por comMarca; nulos fora do SUBSTITUIDO
      substituido_por_id: null as string | null,
      substituido_por_numero: null as number | null,
      substituido_por_origem: null as 'INTRANET' | 'CELTA' | null,
      substituido_em: null as Date | null,
      substituido_origem: null as string | null,
      status_anterior: null as string | null,
      itens: Array.isArray(o.itens) ? o.itens.map((i: any) => this.mapItem(i)) : undefined,
      ajustes_bolsa: Array.isArray(o.ven_bolsa_ajuste) ? o.ven_bolsa_ajuste.map((a: any) => this.mapAjuste(a)) : undefined,
    };
  }

  async listar(f: FiltroListaOrcamento) {
    const where: Prisma.ven_orcamentoWhereInput = {};
    if (f.rep_codigo != null) where.rep_codigo = f.rep_codigo;
    if (f.cli_codigo != null) where.cli_codigo = f.cli_codigo;
    if (f.status) where.status = f.status;
    // Período pela criação, em dias de Cuiabá (UTC−4 fixo, como diaCuiaba): `ate` vale até 23:59:59 do dia.
    if (f.de || f.ate) {
      where.created_at = {
        ...(f.de && { gte: new Date(`${f.de}T00:00:00-04:00`) }),
        ...(f.ate && { lt: new Date(new Date(`${f.ate}T00:00:00-04:00`).getTime() + 86_400_000) }),
      };
    }
    const and: Prisma.ven_orcamentoWhereInput[] = [];
    // O vendedor conhece o orçamento pelo nº da intranet ou pelo do Celta: um campo só procura nos dois.
    if (f.numero != null) and.push({ OR: [{ numero: f.numero }, { celta_orcamento: f.numero }] });
    // Produto: código exato (índice em pro_codigo; até 9 dígitos para caber no INT) ou trecho da descrição;
    // o `some` vira EXISTS na mesma consulta, sem ida extra por orçamento.
    if (f.produto) {
      and.push({
        itens: { some: /^\d+$/.test(f.produto) && f.produto.length <= 9 ? { pro_codigo: Number(f.produto) } : { descricao: { contains: f.produto, mode: 'insensitive' } } },
      });
    }
    // Sinais que a supervisão persegue: fechado sem nº do Celta (não importado), acima da alçada e na fila de aprovação.
    if (f.flag === 'SEM_CELTA') and.push({ status: 'FECHADO', celta_orcamento: null });
    else if (f.flag === 'ACIMA_ALCADA') and.push({ acima_alcada: true });
    else if (f.flag === 'AGUARDANDO') and.push({ status: 'APROVACAO' });
    else if (f.flag === 'RETORNO_HOJE') and.push({ status: 'ADIADO', retorno_em: hojeRetorno() });
    if (and.length) where.AND = and;
    const page = Math.max(1, f.page ?? 1);
    const pageSize = Math.min(200, Math.max(1, f.pageSize ?? 50));
    // Sem flag, os adiados com retorno hoje (dentro dos mesmos filtros) abrem a página 1; as demais páginas
    // seguem a ordem normal sem eles, deslocadas pelo que já foi no topo. `total` é o do filtro (já os inclui).
    const topo = f.flag
      ? []
      : await this.prisma.ven_orcamento.findMany({
          where: { ...where, AND: [...and, { status: 'ADIADO', retorno_em: hojeRetorno() }] },
          orderBy: { created_at: 'desc' },
          // no máximo uma página: o deslocamento das páginas seguintes nunca fica negativo
          take: pageSize,
        });
    const resto = topo.length ? { ...where, AND: [...and, { id: { notIn: topo.map((o) => o.id) } }] } : where;
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.ven_orcamento.count({ where }),
      this.prisma.ven_orcamento.findMany({
        where: resto,
        orderBy: { created_at: 'desc' },
        skip: page === 1 ? 0 : (page - 1) * pageSize - topo.length,
        take: page === 1 ? Math.max(0, pageSize - topo.length) : pageSize,
      }),
    ]);
    const itens = page === 1 ? [...topo, ...rows] : rows;
    return { total, page, pageSize, itens: await this.comMarca(itens.map((r) => this.mapOrcamento(r))) };
  }

  /**
   * Preenche nos SUBSTITUIDO quem os substituiu: nº da intranet quando o substituto existe lá (link),
   * senão o nº do Celta (chave positiva da marca).
   */
  private async comMarca<T extends ReturnType<OrcamentoPrismaRepository['mapOrcamento']>>(orcs: T[]): Promise<T[]> {
    const ids = orcs.filter((o) => o.status === 'SUBSTITUIDO').map((o) => o.id);
    if (!ids.length) return orcs;
    const marcas = await this.prisma.ven_orcamento_substituido.findMany({ where: { orcamento_id: { in: ids } } });
    const subIds = marcas.map((m) => m.substituto_id).filter((s): s is string => !!s);
    const subs = subIds.length ? await this.prisma.ven_orcamento.findMany({ where: { id: { in: subIds } }, select: { id: true, numero: true } }) : [];
    const numPorId = new Map(subs.map((s) => [s.id, s.numero]));
    const porId = new Map(marcas.map((m) => [m.orcamento_id, m]));
    for (const o of orcs) {
      const m = porId.get(o.id);
      if (!m) continue;
      const noIntranet = !!m.substituto_id && numPorId.has(m.substituto_id);
      o.substituido_por_id = noIntranet ? m.substituto_id : null;
      o.substituido_por_numero = noIntranet ? numPorId.get(m.substituto_id!)! : Math.abs(m.substituto);
      o.substituido_por_origem = noIntranet ? 'INTRANET' : 'CELTA';
      o.substituido_em = m.created_at;
      o.substituido_origem = m.origem;
      o.status_anterior = m.status_anterior;
    }
    return orcs;
  }

  /**
   * Marca orçamentos como substituídos numa transação só. O da intranet troca para SUBSTITUIDO apenas se
   * o status ainda é o lido (mesma guarda de atualizarNoStatus); se algum mudou no meio, nada é gravado.
   */
  async marcarSubstituidos(marcas: MarcaSubstituido[], origem: 'BOTAO' | 'ROTINA') {
    if (!marcas.length) return;
    await this.prisma.$transaction(async (tx) => {
      for (const m of marcas) {
        if (!m.orcamento_id) continue;
        const { count } = await tx.ven_orcamento.updateMany({
          where: { id: m.orcamento_id, status: m.status_anterior ?? undefined },
          data: { status: 'SUBSTITUIDO', updated_at: new Date() },
        });
        if (count !== 1) throw new Error(`Orçamento ${m.orcamento_id} mudou de situação; nenhuma substituição gravada.`);
      }
      await tx.ven_orcamento_substituido.createMany({
        data: marcas.map((m) => ({
          orcamento: m.orcamento,
          orcamento_id: m.orcamento_id ?? null,
          substituto: m.substituto,
          substituto_id: m.substituto_id ?? null,
          status_anterior: m.status_anterior ?? null,
          origem,
        })),
      });
    });
  }

  /** Desfaz marcas: o da intranet volta ao status anterior e a linha da marca sai. Devolve as marcas desfeitas. */
  async restaurarSubstituidos(where: Prisma.ven_orcamento_substituidoWhereInput) {
    return this.prisma.$transaction(async (tx) => {
      const linhas = await tx.ven_orcamento_substituido.findMany({ where });
      for (const l of linhas) {
        if (!l.orcamento_id || !l.status_anterior) continue;
        await tx.ven_orcamento.updateMany({
          where: { id: l.orcamento_id, status: 'SUBSTITUIDO' },
          data: { status: l.status_anterior, updated_at: new Date() },
        });
      }
      if (linhas.length) await tx.ven_orcamento_substituido.deleteMany({ where: { id: { in: linhas.map((l) => l.id) } } });
      return linhas;
    });
  }

  /* ----------------------------------------------- usuários (aprovação no Celta) */

  /** Usuário da intranet por id (cuid) ou código (o mesmo USU_CODIGO do Celta), com as permissões. */
  usuarioPorRef(ref: string | null | undefined) {
    const r = (ref ?? '').trim();
    if (!r) return Promise.resolve(null);
    return this.prisma.sis_usuarios.findFirst({
      where: { trash: 0, OR: [{ id: r }, { codigo: r }] },
      select: { id: true, codigo: true, nome: true, vendas_rep_codigo: true, setor: true, vendas_hub_inicial: true, sis_permissoes: { select: { tela: true, editar: true, criar: true } } },
    });
  }

  /** Usuário da intranet dono da carteira do representante. */
  usuarioDoRep(rep: number | null | undefined) {
    if (rep == null) return Promise.resolve(null);
    return this.prisma.sis_usuarios.findFirst({ where: { trash: 0, vendas_rep_codigo: rep }, select: { codigo: true } });
  }

  /** Usuário da intranet pelo nome gravado em aprovado_por (orçamentos aprovados antes do código). */
  usuarioPorNome(nome: string | null | undefined) {
    const n = (nome ?? '').trim();
    if (!n) return Promise.resolve(null);
    return this.prisma.sis_usuarios.findFirst({ where: { trash: 0, nome: { equals: n, mode: 'insensitive' } }, select: { codigo: true } });
  }

  async obter(id: string) {
    const o = await this.prisma.ven_orcamento.findUnique({
      where: { id },
      include: { itens: { orderBy: { item: 'asc' } }, ven_bolsa_ajuste: { orderBy: { pro_codigo: 'asc' } } },
    });
    if (!o) return null;
    const [mapeado] = await this.comMarca([this.mapOrcamento(o)]);
    // nºs que este orçamento juntou pelo botão Unificar ([] = não é unificado)
    const juntou = await this.prisma.ven_orcamento_substituido.findMany({
      where: { substituto_id: id, origem: 'BOTAO' },
      select: { orcamento: true },
      orderBy: { orcamento: 'desc' },
    });
    return { ...mapeado, unificado_de: juntou.map((j) => Math.abs(j.orcamento)) };
  }

  /** Prévia dos itens (ordem da grade), sem custo, desconto máximo nem preço mínimo. */
  async itensPrevia(id: string) {
    const o = await this.prisma.ven_orcamento.findUnique({
      where: { id },
      select: { itens: { orderBy: { item: 'asc' }, select: { pro_codigo: true, descricao: true, quantidade: true, preco_unit: true, total: true } } },
    });
    if (!o) return null;
    const itens = o.itens.map((i) => ({ ...i, quantidade: n(i.quantidade), preco_unit: n(i.preco_unit), total: n(i.total) }));
    return { quantidade_itens: itens.length, itens };
  }

  /**
   * Fila do cron do comparativo: orçamentos já importados no Celta (têm nº) que
   * ainda não bateram. Quem bate vira comparado = true e sai daqui sozinho.
   */
  pendentesComparacao() {
    return this.prisma.ven_orcamento.findMany({
      where: { celta_orcamento: { not: null }, comparado: false },
      select: { id: true, numero: true, empresa: true, cli_codigo: true, cli_nome: true, rep_codigo: true, rep_nome: true, celta_orcamento: true, liberadogerencia: true },
      orderBy: { celta_importado_em: 'asc' },
    });
  }

  /**
   * `liberadogerencia` do orçamento tem três estados:
   *   null  = nenhuma divergência detectada (ou ainda sem condicional);
   *   false = o comparativo (cron ou botão) DIVERGIU e a gerência ainda não liberou;
   *   true  = a gerência liberou (POST /orcamentoBloqueado do sistema-service).
   * Marca a divergência sem sobrescrever um `true`.
   */
  async marcarDivergente(id: string) {
    await this.prisma.ven_orcamento.updateMany({ where: { id, liberadogerencia: null }, data: { liberadogerencia: false } });
  }

  /**
   * Trava de orçamento NOVO do vendedor: existe orçamento do rep, importado no
   * Celta e ainda não comparado, cuja divergência foi detectada e a gerência NÃO
   * liberou. Vale a marca no orçamento (`liberadogerencia = false`); o flag
   * `orcamentoBloqueado` do cadastro entra só como retaguarda para orçamentos
   * bloqueados antes da marca existir (`liberadogerencia` ainda null).
   * Liberado pela gerência (`true`) nunca trava, mesmo que continue divergindo.
   */
  async travaDoRep(rep_codigo: number) {
    const [usuarios, candidatos] = await Promise.all([
      this.prisma.sis_usuarios.findMany({ where: { vendas_rep_codigo: rep_codigo, trash: 0 }, select: { orcamentoBloqueado: true } }),
      this.prisma.ven_orcamento.findMany({
        where: { rep_codigo, comparado: false, celta_orcamento: { not: null }, NOT: { liberadogerencia: true } },
        select: { id: true, numero: true, celta_orcamento: true, cli_nome: true, liberadogerencia: true },
        orderBy: { celta_importado_em: 'asc' },
      }),
    ]);
    const bloqueado = usuarios.some((u) => u.orcamentoBloqueado === true);
    const pendentes = candidatos
      .filter((c) => c.liberadogerencia === false || bloqueado)
      .map(({ liberadogerencia: _l, ...c }) => c);
    return { rep_codigo, bloqueado, pendentes, travado: pendentes.length > 0 };
  }

  /** Comparativo bateu em tudo: comparado = true. */
  async marcarComparado(id: string) {
    await this.prisma.ven_orcamento.update({ where: { id }, data: { comparado: true } });
  }

  /**
   * Divergência: orcamentoBloqueado = true para quem tem o vendas_rep_codigo.
   * Devolve quantos MUDARAM de estado (já bloqueado não conta) — é o que decide
   * se vale emitir aviso, para o cron não avisar de novo a cada 30 s.
   */
  async bloquearRep(rep_codigo: number): Promise<number> {
    const { count } = await this.prisma.sis_usuarios.updateMany({
      // A coluna é nula para quem nunca foi bloqueado: `NOT (x = true)` no SQL pularia os nulos.
      where: { vendas_rep_codigo: rep_codigo, OR: [{ orcamentoBloqueado: false }, { orcamentoBloqueado: null }] },
      data: { orcamentoBloqueado: true },
    });
    return count;
  }

  /**
   * Grava o resultado do comparativo; divergência bloqueia o vendedor
   * (sis_usuarios.vendas_rep_codigo = rep_codigo), salvo se a gerência já liberou
   * este orçamento (`liberadoGerencia`).
   */
  async gravarComparacao(id: string, comparado: boolean, rep_codigo: number | null, liberadoGerencia = false) {
    await this.prisma.$transaction(async (tx) => {
      await tx.ven_orcamento.update({ where: { id }, data: { comparado } });
      // Divergiu sem liberação: marca no orçamento (null → false) — é isso que trava.
      if (!comparado && !liberadoGerencia) {
        await tx.ven_orcamento.updateMany({ where: { id, liberadogerencia: null }, data: { liberadogerencia: false } });
      }
      if (!comparado && rep_codigo != null && !liberadoGerencia) {
        await tx.sis_usuarios.updateMany({ where: { vendas_rep_codigo: rep_codigo }, data: { orcamentoBloqueado: true } });
      }
    });
  }

  /** Promoções do portal B2B gravadas para os itens do orçamento. */
  async promosPortal(orcamentoId: string): Promise<Array<{ pro_codigo: number; preco: number; fim: Date; descricao: string }>> {
    const rows = await this.prisma.ven_orcamento_promo_portal.findMany({ where: { orcamento_id: orcamentoId } });
    return rows.map((r) => ({ pro_codigo: r.pro_codigo, preco: Number(r.preco), fim: r.fim, descricao: r.descricao }));
  }

  async salvarPromosPortal(orcamentoId: string, promos: Array<{ pro_codigo: number; preco: number; fim: Date; descricao: string }>) {
    if (!promos.length) return;
    await this.prisma.ven_orcamento_promo_portal.createMany({
      data: promos.map((p) => ({ orcamento_id: orcamentoId, ...p })),
      skipDuplicates: true,
    });
  }

  async criar(cab: Prisma.ven_orcamentoUncheckedCreateInput, itens: Prisma.ven_orcamento_itemUncheckedCreateInput[]) {
    const o = await this.prisma.ven_orcamento.create({
      data: { ...cab, itens: { create: itens.map(({ orcamento_id: _o, ...i }) => i) } },
      include: { itens: { orderBy: { item: 'asc' } }, ven_bolsa_ajuste: true },
    });
    return this.mapOrcamento(o);
  }

  /** Regrava só o DIFAL dos itens (por nº do item) e o total de DIFAL do cabeçalho; o resto do orçamento não muda. */
  async atualizarDifal(id: string, itens: Array<{ item: number; difal: number; difal_pct: number | null }>, difal: number) {
    const o = await this.prisma.$transaction(async (tx) => {
      for (const i of itens) {
        await tx.ven_orcamento_item.updateMany({ where: { orcamento_id: id, item: i.item }, data: { difal: i.difal, difal_pct: i.difal_pct } });
      }
      return tx.ven_orcamento.update({
        where: { id },
        data: { difal, updated_at: new Date() },
        include: { itens: { orderBy: { item: 'asc' } }, ven_bolsa_ajuste: { orderBy: { pro_codigo: 'asc' } } },
      });
    });
    return this.mapOrcamento(o);
  }

  /**
   * Atualiza o cabeçalho só se o status ainda é o lido (aprovar × devolver ao mesmo tempo: só a
   * primeira ação grava). null = o status mudou no meio do caminho.
   */
  async atualizarNoStatus(id: string, status: string, cab: Prisma.ven_orcamentoUncheckedUpdateManyInput) {
    const { count } = await this.prisma.ven_orcamento.updateMany({ where: { id, status }, data: cab });
    if (count) await this.fixarUnificacao(id, cab);
    return count ? this.obter(id) : null;
  }

  /**
   * Unificado enviado ao cliente: a unificação fica definitiva (o cancelamento não devolve mais os
   * anteriores, mesmo que uma edição o leve de volta a RASCUNHO). Chamado em toda gravação de cabeçalho.
   */
  private async fixarUnificacao(id: string, cab: { enviado_em?: unknown }) {
    if (!(cab.enviado_em instanceof Date)) return;
    await this.prisma.ven_orcamento_substituido.updateMany({
      where: { substituto_id: id, origem: 'BOTAO', fixado_em: null },
      data: { fixado_em: cab.enviado_em },
    });
  }

  /** Regrava cabeçalho e itens (os itens são substituídos por inteiro); `limparAjustes` apaga os ajustes da bolsa junto. */
  async atualizar(
    id: string,
    cab: Prisma.ven_orcamentoUncheckedUpdateInput,
    itens?: Prisma.ven_orcamento_itemUncheckedCreateInput[],
    limparAjustes = false,
  ) {
    const o = await this.prisma.$transaction(async (tx) => {
      if (itens) {
        await tx.ven_orcamento_item.deleteMany({ where: { orcamento_id: id } });
        if (itens.length) await tx.ven_orcamento_item.createMany({ data: itens });
      }
      if (limparAjustes) await tx.ven_bolsa_ajuste.deleteMany({ where: { orcamento_id: id } });
      return tx.ven_orcamento.update({
        where: { id },
        data: cab,
        include: { itens: { orderBy: { item: 'asc' } }, ven_bolsa_ajuste: { orderBy: { pro_codigo: 'asc' } } },
      });
    });
    await this.fixarUnificacao(id, cab);
    return this.mapOrcamento(o);
  }

  /**
   * Venda perdida por falta de saldo ao concluir o orçamento: uma linha por item
   * e orçamento (reabrir e decidir de novo atualiza a quantidade, não duplica).
   */
  async registrarVendaPerdida(
    o: { id: string; numero: number; cli_codigo: number; rep_codigo: number | null },
    linhas: Array<{ pro_codigo: number; descricao: string | null; quantidade: number; similar_disponivel?: string | null; justificativa?: string | null }>,
    usuario?: { usuario_id?: string; usuario_nome?: string },
  ) {
    for (const l of linhas) {
      const extras = { similar_disponivel: l.similar_disponivel ?? null, justificativa: l.justificativa ?? null };
      // O vendedor já registrou este item hoje pela pesquisa (F7), sem orçamento: o registro
      // passa a ser o do orçamento, em vez de contar a mesma perda duas vezes.
      const daPesquisa = await this.vendaPerdidaPesquisaHoje(o.cli_codigo, l.pro_codigo);
      if (daPesquisa) {
        await this.prisma.ven_venda_perdida.deleteMany({ where: { orcamento_id: o.id, pro_codigo: l.pro_codigo } });
        await this.prisma.ven_venda_perdida.update({
          where: { id: daPesquisa.id },
          data: { orcamento_id: o.id, orcamento_numero: o.numero, quantidade: l.quantidade, rep_codigo: o.rep_codigo, usuario_id: usuario?.usuario_id ?? null, usuario_nome: usuario?.usuario_nome ?? null, ...extras },
        });
        continue;
      }
      await this.prisma.ven_venda_perdida.upsert({
        where: { orcamento_id_pro_codigo: { orcamento_id: o.id, pro_codigo: l.pro_codigo } },
        create: {
          orcamento_id: o.id,
          orcamento_numero: o.numero,
          pro_codigo: l.pro_codigo,
          descricao: l.descricao,
          quantidade: l.quantidade,
          cli_codigo: o.cli_codigo,
          rep_codigo: o.rep_codigo,
          usuario_id: usuario?.usuario_id ?? null,
          usuario_nome: usuario?.usuario_nome ?? null,
          ...extras,
        },
        update: { quantidade: l.quantidade, usuario_id: usuario?.usuario_id ?? null, usuario_nome: usuario?.usuario_nome ?? null, created_at: new Date(), ...extras },
      });
    }
  }

  /** Registro de hoje (dia de Cuiabá) do item para o cliente, feito pela pesquisa (sem orçamento). */
  private async vendaPerdidaPesquisaHoje(cli: number, pro: number) {
    const [de, ate] = diaCuiaba();
    return this.prisma.ven_venda_perdida.findFirst({ where: { cli_codigo: cli, pro_codigo: pro, orcamento_id: null, created_at: { gte: de, lt: ate } } });
  }

  /**
   * Venda perdida pela PESQUISA (F7): sem orçamento, uma por cliente + produto + dia —
   * repetir no mesmo dia só atualiza. Com o orçamento já salvo, vai pelo caminho do Fechou.
   */
  async registrarVendaPerdidaPesquisa(l: {
    cli_codigo: number; rep_codigo: number | null; pro_codigo: number; descricao: string | null;
    similar_disponivel: string | null; justificativa: string | null; usuario_id: string | null; usuario_nome: string | null;
  }) {
    const atual = await this.vendaPerdidaPesquisaHoje(l.cli_codigo, l.pro_codigo);
    const dados = { descricao: l.descricao, rep_codigo: l.rep_codigo, similar_disponivel: l.similar_disponivel, justificativa: l.justificativa, usuario_id: l.usuario_id, usuario_nome: l.usuario_nome };
    if (atual) return this.prisma.ven_venda_perdida.update({ where: { id: atual.id }, data: dados });
    return this.prisma.ven_venda_perdida.create({ data: { ...dados, cli_codigo: l.cli_codigo, pro_codigo: l.pro_codigo, quantidade: 1, motivo: 'SEM_SALDO', orcamento_id: null } });
  }

  /** Itens com venda perdida registrada HOJE para o cliente (pesquisa ou Fechou) — o selo na pesquisa. */
  async vendasPerdidasHoje(cli: number, codigos: number[]): Promise<Set<number>> {
    if (!codigos.length) return new Set();
    const [de, ate] = diaCuiaba();
    const rows = await this.prisma.ven_venda_perdida.findMany({
      where: { cli_codigo: cli, pro_codigo: { in: codigos }, created_at: { gte: de, lt: ate } },
      select: { pro_codigo: true },
    });
    return new Set(rows.map((r) => r.pro_codigo));
  }

  /* ------------------------------------------------ ajuste da bolsa negativa */

  /** Grava (ou regrava) o ajuste da linha e, se vier, a aprovação no cabeçalho — juntos. */
  async salvarAjuste(
    a: Omit<Prisma.ven_bolsa_ajusteUncheckedCreateInput, 'id' | 'created_at' | 'updated_at'>,
    cab: Prisma.ven_orcamentoUncheckedUpdateInput,
  ) {
    await this.prisma.$transaction([
      this.prisma.ven_bolsa_ajuste.upsert({
        where: { orcamento_id_pro_codigo: { orcamento_id: a.orcamento_id, pro_codigo: a.pro_codigo } },
        create: a,
        update: { ...a, updated_at: new Date() },
      }),
      this.prisma.ven_orcamento.update({ where: { id: a.orcamento_id }, data: cab }),
    ]);
    await this.fixarUnificacao(a.orcamento_id, cab);
  }

  async apagarAjuste(orcamentoId: string, proCodigo: number) {
    await this.prisma.ven_bolsa_ajuste.deleteMany({ where: { orcamento_id: orcamentoId, pro_codigo: proCodigo } });
  }

  /**
   * Ajustes com o orçamento e a linha (preço do orçamento): por vendedor e importados no Celta
   * desde `importadosDesde` (bolsa do mês), ou pelo período do ajuste (listagem).
   */
  async ajustes(f: { rep?: number; importadosDesde?: Date; de?: Date; ate?: Date; ajustador?: string; motivo?: string; pro?: number }) {
    const where: Prisma.ven_bolsa_ajusteWhereInput = {};
    if (f.rep != null) where.rep_codigo = f.rep;
    if (f.pro != null) where.pro_codigo = f.pro;
    if (f.motivo) where.motivo = f.motivo;
    if (f.ajustador) where.ajustado_por = { contains: f.ajustador, mode: 'insensitive' };
    if (f.de || f.ate) where.created_at = { ...(f.de ? { gte: f.de } : {}), ...(f.ate ? { lt: f.ate } : {}) };
    if (f.importadosDesde) where.ven_orcamento = { celta_importado_em: { gte: f.importadosDesde } };
    const rows = await this.prisma.ven_bolsa_ajuste.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: 2000,
      include: {
        ven_orcamento: {
          select: {
            numero: true, celta_orcamento: true, celta_importado_em: true, cli_nome: true, rep_nome: true,
            itens: { select: { pro_codigo: true, descricao: true, preco_unit: true } },
          },
        },
      },
    });
    return rows.map((r) => {
      const item = r.ven_orcamento.itens.find((i) => i.pro_codigo === r.pro_codigo);
      return {
        ...this.mapAjuste(r),
        id: r.id,
        orcamento_id: r.orcamento_id,
        cli_codigo: r.cli_codigo,
        rep_codigo: r.rep_codigo,
        orcamento_numero: r.ven_orcamento.numero,
        celta_orcamento: r.ven_orcamento.celta_orcamento,
        celta_importado_em: r.ven_orcamento.celta_importado_em,
        cli_nome: r.ven_orcamento.cli_nome,
        rep_nome: r.ven_orcamento.rep_nome,
        descricao: item?.descricao ?? null,
        preco_unit: n(item?.preco_unit),
      };
    });
  }

  /** Vendedores com orçamento FECHADO desde `desde` — os que o aquecimento da bolsa prepara. */
  async repsComFechados(desde: Date): Promise<number[]> {
    const rows = await this.prisma.ven_orcamento.findMany({
      where: { status: 'FECHADO', desfecho_em: { gte: desde }, rep_codigo: { not: null } },
      distinct: ['rep_codigo'],
      select: { rep_codigo: true },
    });
    return rows.map((r) => r.rep_codigo!);
  }

  /** FECHADOS do vendedor com desfecho desde `desde`, com os itens — o que o extrato casa com as NFs. */
  async fechadosParaCasar(rep: number, desde: Date) {
    const rows = await this.prisma.ven_orcamento.findMany({
      where: { rep_codigo: rep, status: 'FECHADO', desfecho_em: { gte: desde } },
      select: {
        id: true, numero: true, cli_codigo: true, rep_codigo: true, celta_orcamento: true, celta_importado_em: true, desfecho_em: true,
        itens: { select: { pro_codigo: true, quantidade: true, preco_unit: true, custo_ref: true, promocao_codigo: true, fora_promocao: true, oferta_tipo: true, oferta_item_id: true }, orderBy: { item: 'asc' } },
      },
    });
    return rows.map((r) => ({
      ...r,
      itens: r.itens.map((i) => ({
        pro_codigo: i.pro_codigo, quantidade: n(i.quantidade), preco_unit: n(i.preco_unit), custo_ref: nn(i.custo_ref),
        promo_portal: i.promocao_codigo === PROMOCAO_PORTAL && !i.fora_promocao,
        fora_bolsa: foraDaBolsa(i.oferta_tipo) && !i.fora_promocao,
        oferta_item_id: i.fora_promocao ? null : i.oferta_item_id,
      })),
    }));
  }

  /** Itens e ajustes da bolsa dos orçamentos — a bolsa do orçamento recalculada na leitura. */
  async itensParaBolsa(ids: string[]) {
    const rows = await this.prisma.ven_orcamento.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        itens: { select: { pro_codigo: true, quantidade: true, preco_unit: true, total: true, custo_ref: true, preco_tabela: true, promocao_codigo: true, fora_promocao: true, oferta_tipo: true } },
        ven_bolsa_ajuste: { select: { quantidade: true, assumido_unit: true } },
      },
    });
    return new Map(
      rows.map((r) => [
        r.id,
        {
          itens: r.itens.map((i) => ({ ...i, quantidade: n(i.quantidade), preco_unit: n(i.preco_unit), total: n(i.total), custo_ref: nn(i.custo_ref), preco_tabela: n(i.preco_tabela) })),
          ajustes: r.ven_bolsa_ajuste.map((a) => ({ quantidade: n(a.quantidade), assumido_unit: n(a.assumido_unit) })),
        },
      ]),
    );
  }

  /**
   * Orçamentos abertos deste vendedor (ENVIADO/APROVACAO/ADIADO) que ainda são venda possível — para a bolsa projetada.
   * Vencido (validade antes de hoje em Cuiabá) não conta; adiado conta enquanto o retorno for de hoje em diante.
   * Validade nula sem retorno futuro fica fora.
   */
  async abertosDoVendedor(rep: number) {
    const hoje = hojeRetorno();
    return this.prisma.ven_orcamento.findMany({
      where: {
        rep_codigo: rep,
        status: { in: ['ENVIADO', 'APROVACAO', 'ADIADO'] },
        OR: [{ validade: { gte: hoje } }, { status: 'ADIADO', retorno_em: { gte: hoje } }],
      },
      select: {
        id: true, numero: true, cli_nome: true, total: true, desconto_total: true, subtotal: true,
        itens: { select: { quantidade: true, custo_ref: true, total: true, preco_tabela: true, fora_promocao: true, oferta_tipo: true } },
      },
    });
  }
}
